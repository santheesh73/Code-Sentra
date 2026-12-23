import { readFileSync } from "node:fs";
import { launchPulseBrowser } from "@codesentra/checks";
import { pulseHandler } from "@codesentra/checks/job";
import { loadConfig } from "@codesentra/config";
import { installShutdown } from "@codesentra/core";
import { keyring } from "@codesentra/core/crypto";
import { createDatabase } from "@codesentra/db";
import { diagnosticHandler, startQueueClient, startWorker } from "@codesentra/queue";
import { defaultPolicy, type FetchPolicy, testPolicy } from "@codesentra/ssrf";
import { objectStoreFromEnv } from "@codesentra/storage";
import { initTelemetry } from "@codesentra/telemetry/init";
import { startMetricsServer } from "@codesentra/telemetry/metrics";
import pino from "pino";
import type { Browser } from "playwright-core";

const config = loadConfig("worker-pulse");
// Tracing (OTLP) and error reporting (Sentry), each only when configured (Section 19).
const telemetry = initTelemetry({
  service: "worker-pulse",
  environment: config.NODE_ENV,
  otlpEndpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
  sentryDsn: config.SENTRY_DSN,
});
const log = pino({ level: config.LOG_LEVEL, base: { service: "worker-pulse" } });

const store = objectStoreFromEnv(config);
if (!store)
  log.warn(
    "object storage not configured: screenshots are not stored; diagnostic storage step is skipped",
  );

// Test-only SSRF allowance (packages/config refuses it unless NODE_ENV=test).
let policy: FetchPolicy = defaultPolicy();
if (config.PULSE_TEST_ALLOW_HOSTS) {
  const hosts = config.PULSE_TEST_ALLOW_HOSTS.split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  const ca = config.PULSE_TEST_CA_FILE
    ? readFileSync(config.PULSE_TEST_CA_FILE, "utf8")
    : undefined;
  policy = testPolicy(hosts, { ca });
  log.warn({ hosts }, "TEST ONLY: SSRF address check disabled for these hosts");
}

// One browser per worker, relaunched if it crashes.
let browser: Browser | null = null;
let launching: Promise<{ browser: Browser } | { browser: null; reason: string }> | null = null;
async function getBrowser() {
  if (browser?.isConnected()) return { browser };
  launching ??= launchPulseBrowser().then((r) => {
    launching = null;
    if (r.browser) {
      browser = r.browser;
      log.info("chromium ready");
    } else {
      log.error(
        { reason: r.reason },
        "chromium unavailable; render checks will be recorded as gaps",
      );
    }
    return r;
  });
  return launching;
}

const db = createDatabase(config.DATABASE_URL, {
  applicationName: "codesentra-worker-pulse",
  max: config.DB_POOL_MAX,
  onError: (e) => log.error({ err: e.message }, "database connection error"),
});
const queue = await startQueueClient(config.DATABASE_URL, {
  onError: (e) => log.error({ err: e.message }, "queue error"),
});
const pulse = pulseHandler({
  policy,
  store,
  getBrowser,
  slowThresholdMs: config.PULSE_SLOW_THRESHOLD_MS,
  encryptionKey: keyring(config.ENCRYPTION_KEY, config.ENCRYPTION_KEY_PREVIOUS),
});
const worker = await startWorker({
  db,
  queue,
  log,
  concurrency: config.WORKER_CONCURRENCY,
  handlers: {
    "system.diagnostic": diagnosticHandler({ store }),
    "pulse.run": pulse,
    // Targeted re-checks (Section 10d) are Pulse runs of one check group.
    "issue.recheck": pulse,
  },
});
log.info("worker-pulse ready");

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
    await worker.stop();
    await queue.stop();
    await browser?.close().catch(() => {});
    await db.close();
    await metricsServer?.close();
    await telemetry.shutdown();
  },
});
