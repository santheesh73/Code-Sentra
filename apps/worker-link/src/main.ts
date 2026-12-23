import { PULSE_GROUPS } from "@codesentra/checks";
import { loadConfig } from "@codesentra/config";
import { installShutdown, ScanStage } from "@codesentra/core";
import { keyring } from "@codesentra/core/crypto";
import { createDatabase, pruneExpiredRuns } from "@codesentra/db";
import { GithubApp } from "@codesentra/github";
import { linkHandler } from "@codesentra/link/job";
import {
  type EmailTransport,
  isSlackWebhookUrl,
  outboxTransport,
  resendTransport,
  smtpTransport,
} from "@codesentra/notify";
import { runDueSchedules, startQueueClient, startWorker } from "@codesentra/queue";
import { initTelemetry } from "@codesentra/telemetry/init";
import { startMetricsServer } from "@codesentra/telemetry/metrics";
import pino from "pino";

const config = loadConfig("worker-link");
// Tracing (OTLP) and error reporting (Sentry), each only when configured (Section 19).
const telemetry = initTelemetry({
  service: "worker-link",
  environment: config.NODE_ENV,
  otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
  sentryDsn: config.SENTRY_DSN,
});
const log = pino({ level: config.LOG_LEVEL, base: { service: "worker-link" } });

// The current key seals; retired ones still open values until `reseal` runs (ADR 0024).
const keys = keyring(config.ENCRYPTION_KEY, config.ENCRYPTION_KEY_PREVIOUS);
const db = createDatabase(config.DATABASE_URL, {
  applicationName: "codesentra-worker-link",
  max: config.DB_POOL_MAX,
  onError: (e) => log.error({ err: e.message }, "database connection error"),
});
const queue = await startQueueClient(config.DATABASE_URL, {
  onError: (e) => log.error({ err: e.message }, "queue error"),
});
const github =
  config.integrations.github_app && config.GITHUB_APP_ID && config.GITHUB_APP_PRIVATE_KEY
    ? new GithubApp({
        appId: config.GITHUB_APP_ID,
        privateKey: config.GITHUB_APP_PRIVATE_KEY,
        apiBaseUrl: config.GITHUB_API_BASE_URL,
      })
    : null;

let email: EmailTransport | null = null;
if (config.EMAIL_TRANSPORT === "smtp" && config.NODE_ENV !== "production")
  email = smtpTransport(
    config.SMTP_HOST,
    config.SMTP_PORT,
    config.EMAIL_FROM ?? "codesentra@localhost",
  );
else if (config.EMAIL_TRANSPORT === "outbox" && config.NODE_ENV !== "production")
  email = outboxTransport(config.EMAIL_OUTBOX_DIR);
else if (config.integrations.email && config.EMAIL_PROVIDER_API_KEY && config.EMAIL_FROM)
  email = resendTransport(config.EMAIL_PROVIDER_API_KEY, config.EMAIL_FROM);

// Slack webhooks live on one fixed public host: the URL is checked again before every
// post and redirects are refused, so a stored destination cannot be turned at another host.
const testHosts = new Set(
  (config.PULSE_TEST_ALLOW_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean),
);
const slackFetch = (url: string, init: RequestInit) => {
  if (!isSlackWebhookUrl(url, testHosts))
    return Promise.reject(new Error("not a Slack webhook URL"));
  return fetch(url, { ...init, redirect: "error" });
};

// Link reads stored evidence and code facts and writes issues, check runs and alerts; it
// never fetches or runs the user's code.
const worker = await startWorker({
  db,
  queue,
  log,
  concurrency: config.WORKER_CONCURRENCY,
  handlers: {
    "link.run": linkHandler({
      github,
      appUrl: config.PUBLIC_APP_URL,
      notifier: { encryptionKey: keys, email, slackFetch },
    }),
  },
});

// Recurring Pulses (schedule.tick): any number of replicas may tick; claims SKIP LOCKED.
let ticking = false;
const tick = async () => {
  if (ticking) return;
  ticking = true;
  try {
    const r = await runDueSchedules({
      db,
      queue,
      pulseSteps: PULSE_GROUPS,
      scanSteps: ScanStage.options,
      encryptionKey: keys,
    });
    if (r.started.length || r.failed.length) log.info(r, "schedules fired");
  } catch (e) {
    log.error({ err: (e as Error).message }, "schedule tick failed");
  } finally {
    ticking = false;
  }
};
const scheduler =
  config.SCHEDULER_INTERVAL_SECONDS > 0
    ? setInterval(() => void tick(), config.SCHEDULER_INTERVAL_SECONDS * 1000)
    : null;

// Data retention (Section 20): prune terminal, unreferenced runs older than the window every
// few hours, until nothing is left to prune (a pass can free the parents of what it deleted).
// Any replica may run it. 0 disables it.
const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
let pruning = false;
let draining = false;
const prune = async () => {
  if (pruning) return;
  pruning = true;
  try {
    let deletedRuns = 1;
    while (deletedRuns > 0 && !draining) {
      ({ deletedRuns } = await pruneExpiredRuns(db, config.DATA_RETENTION_DAYS, {
        maxRuns: 10_000,
      }));
      if (deletedRuns > 0)
        log.info({ deletedRuns, days: config.DATA_RETENTION_DAYS }, "retention sweep");
    }
  } catch (e) {
    log.error({ err: (e as Error).message }, "retention sweep failed");
  } finally {
    pruning = false;
  }
};
const retention =
  config.DATA_RETENTION_DAYS > 0 ? setInterval(() => void prune(), RETENTION_INTERVAL_MS) : null;
if (retention) {
  retention.unref?.();
  void prune(); // once at startup
}
log.info(
  { email: email?.kind ?? null, scheduler_seconds: config.SCHEDULER_INTERVAL_SECONDS },
  "worker-link ready",
);

const metricsServer = config.METRICS_PORT
  ? await startMetricsServer({
      host: config.METRICS_HOST,
      port: config.METRICS_PORT,
      onError: (e) => log.error({ err: e.message }, "metrics failed"),
    })
  : null;

installShutdown({
  log,
  drain: async () => {
    draining = true;
    if (scheduler) clearInterval(scheduler);
    if (retention) clearInterval(retention);
    await worker.stop();
    await queue.stop();
    await db.close();
    await metricsServer?.close();
    await telemetry.shutdown();
  },
});
