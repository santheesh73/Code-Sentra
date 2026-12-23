import { loadConfig } from "@codesentra/config";
import { installShutdown } from "@codesentra/core";
import { createDatabase } from "@codesentra/db";
import { GithubApp } from "@codesentra/github";
import {
  type EmailTransport,
  outboxTransport,
  resendTransport,
  smtpTransport,
} from "@codesentra/notify";
import { collectQueueMetrics, createRunEventListener, startQueueClient } from "@codesentra/queue";
import { objectStoreFromEnv } from "@codesentra/storage";
import { initTelemetry } from "@codesentra/telemetry/init";
import { metrics, startMetricsServer } from "@codesentra/telemetry/metrics";
import pino from "pino";
import { buildApp } from "./app.js";
import { createAuthService } from "./auth/service.js";
import { createAuthz } from "./authz.js";
import { readiness } from "./routes/health.js";

const config = loadConfig("api");
// Tracing (OTLP) and error reporting (Sentry), each only when configured (Section 19).
const telemetry = initTelemetry({
  service: "api",
  environment: config.NODE_ENV,
  otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
  sentryDsn: config.SENTRY_DSN,
});
const log = pino({
  level: config.LOG_LEVEL,
  redact: ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]'],
});

const db = createDatabase(config.DATABASE_URL, {
  applicationName: "codesentra-api",
  max: config.DB_POOL_MAX,
  onError: (e) => log.error({ err: e.message }, "database connection error"),
});
const queue = await startQueueClient(config.DATABASE_URL, {
  onError: (e) => log.error({ err: e.message }, "queue error"),
});
const events = await createRunEventListener(config.DATABASE_URL, {
  onError: (e) => log.error({ err: e.message }, "run event listener error"),
});

let email: EmailTransport | null = null;
if (config.EMAIL_TRANSPORT === "smtp" && config.NODE_ENV !== "production") {
  email = smtpTransport(
    config.SMTP_HOST,
    config.SMTP_PORT,
    config.EMAIL_FROM ?? "codesentra@localhost",
  );
} else if (config.EMAIL_TRANSPORT === "outbox" && config.NODE_ENV !== "production") {
  email = outboxTransport(config.EMAIL_OUTBOX_DIR);
  log.warn(
    { dir: config.EMAIL_OUTBOX_DIR },
    "email outbox transport: sign-in links are written to disk, not sent",
  );
} else if (config.integrations.email && config.EMAIL_PROVIDER_API_KEY && config.EMAIL_FROM) {
  email = resendTransport(config.EMAIL_PROVIDER_API_KEY, config.EMAIL_FROM);
}

for (const [name, on] of Object.entries(config.integrations)) {
  if (!on && ["s3", "github_oauth", "github_app", "email", "slack"].includes(name)) {
    log.warn({ integration: name }, "integration not configured; dependent features answer 501");
  }
}

if (config.NODE_ENV === "production" && !config.PROXY_SECRET)
  log.warn(
    "PROXY_SECRET is not set: if the web app reaches this API over the internet, all its visitors share one rate limit",
  );

const store = objectStoreFromEnv(config);
const auth = createAuthService(db);
const { app } = await buildApp(
  {
    config,
    db,
    auth,
    authz: createAuthz(db),
    queue,
    events,
    email,
    store,
    cookie: { secure: new URL(config.PUBLIC_APP_URL).protocol === "https:" },
    fetch,
    github:
      config.integrations.github_app && config.GITHUB_APP_ID && config.GITHUB_APP_PRIVATE_KEY
        ? new GithubApp({
            appId: config.GITHUB_APP_ID,
            privateKey: config.GITHUB_APP_PRIVATE_KEY,
            apiBaseUrl: config.GITHUB_API_BASE_URL,
            clientId: config.GITHUB_APP_CLIENT_ID,
            clientSecret: config.GITHUB_APP_CLIENT_SECRET,
            oauthBaseUrl: config.GITHUB_OAUTH_BASE_URL,
          })
        : null,
  },
  { logger: log },
);

const purge = setInterval(() => {
  auth.purgeExpired().catch((e) => log.error({ err: (e as Error).message }, "purge failed"));
}, 3_600_000);
purge.unref();

await app.listen({ host: config.API_HOST, port: config.API_PORT });

// The queue and dependency gauges are the same whichever replica reads them; alerts use max().
let collectedAt = 0;
const metricsServer = config.METRICS_PORT
  ? await startMetricsServer({
      host: config.METRICS_HOST,
      port: config.METRICS_PORT,
      onError: (e) => log.error({ err: e.message }, "metrics collection failed"),
      collect: async () => {
        metrics.dbConnections.set({ state: "open" }, db.pool.totalCount);
        metrics.dbConnections.set({ state: "idle" }, db.pool.idleCount);
        metrics.dbConnections.set({ state: "waiting" }, db.pool.waitingCount);
        if (Date.now() - collectedAt < 10_000) return;
        collectedAt = Date.now();
        const { ok, checks } = await readiness({ db, queue, store });
        metrics.ready.set(ok ? 1 : 0);
        metrics.readyStorage.set(checks.storage === "error" ? 0 : 1);
        if (checks.database === "ok") await collectQueueMetrics(db);
      },
    })
  : null;

installShutdown({
  log,
  drain: async () => {
    clearInterval(purge);
    await metricsServer?.close();
    await app.close();
    await events.close();
    await queue.stop();
    await db.close();
    await telemetry.shutdown();
  },
});
