import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from "prom-client";

/**
 * Prometheus metrics (ADR 0038). Every series infra/observability/alerts.yml reads is defined
 * here or by `up`, which Prometheus itself records. Labels are route templates, job types and
 * fixed words only: never an id, URL or tenant, so the number of series stays bounded.
 */
export const registry = new Registry();

const histogram = <L extends string>(name: string, help: string, labels: L[], buckets: number[]) =>
  new Histogram({ name, help, labelNames: labels, buckets, registers: [registry] });
const counter = <L extends string>(name: string, help: string, labels: L[]) =>
  new Counter({ name, help, labelNames: labels, registers: [registry] });
const gauge = <L extends string>(name: string, help: string, labels: L[]) =>
  new Gauge({ name, help, labelNames: labels, registers: [registry] });

export const metrics = {
  httpRequests: counter("cs_http_requests_total", "API requests answered", [
    "method",
    "route",
    "status",
  ]),
  httpDuration: histogram(
    "cs_http_request_duration_seconds",
    "API request duration, without event streams",
    ["method", "route"],
    [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  ),
  streams: gauge("cs_http_streams", "Open run event streams", []),
  /** outcome: succeeded | partial | failed (terminal), retried or handed_back (will run again). */
  jobs: counter("cs_job_total", "Job attempts finished", ["job_type", "outcome"]),
  jobDuration: histogram(
    "cs_job_duration_seconds",
    "Job attempt duration",
    ["job_type"],
    [0.5, 1, 2.5, 5, 10, 20, 30, 60, 120, 300, 600, 900],
  ),
  jobWait: histogram(
    "cs_job_wait_seconds",
    "Time a job's first attempt waited in the queue",
    ["job_type"],
    [0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800],
  ),
  stepGaps: counter("cs_step_gaps_total", "Steps skipped with a named gap", [
    "job_type",
    "step",
    "cause",
  ]),
  recovered: counter("cs_runs_recovered_total", "Runs the reconciliation sweep repaired", [
    "action",
  ]),
  queueJobs: gauge("cs_queue_jobs", "Jobs in the queue", ["job_type", "state"]),
  oldestJobAge: gauge(
    "pgboss_oldest_job_age_seconds",
    "How long the oldest job that is ready to run has waited",
    ["job_type"],
  ),
  deadLetters: gauge("pgboss_dead_letters", "Jobs that failed for good and are still kept", [
    "job_type",
  ]),
  dbConnections: gauge("cs_db_pool_connections", "Connections of this process's database pool", [
    "state",
  ]),
  ready: gauge("cs_ready_up", "1 when /ready would answer 200", []),
  readyStorage: gauge("cs_ready_storage_up", "1 when object storage is reachable", []),
};

/** The dependency a gap names, as a bounded label. */
export function gapCause(reason: string): "sandbox" | "llm" | "storage" | "other" {
  if (/sandbox|docker|runtime/i.test(reason)) return "sandbox";
  if (/\bLLM\b|anthropic|report model|token (cap|budget)|monthly/i.test(reason)) return "llm";
  if (/object storage/i.test(reason)) return "storage";
  return "other";
}

export interface MetricsServer {
  port: number;
  close(): Promise<void>;
}

/**
 * Serves `/metrics` and `/live` on their own port, so they are never reachable through the
 * public API. `/live` answers while the event loop runs: a container healthcheck for the
 * workers, which have no other HTTP server.
 */
export async function startMetricsServer(opts: {
  host: string;
  port: number;
  /** Refreshes gauges read from elsewhere before each scrape. A failure skips the refresh. */
  collect?: () => Promise<void>;
  onError?: (e: Error) => void;
}): Promise<MetricsServer> {
  collectDefaultMetrics({ register: registry });
  const server = createServer(async (req, res) => {
    const path = req.url?.split("?")[0];
    if (req.method !== "GET" || (path !== "/metrics" && path !== "/live")) {
      res.writeHead(404).end();
      return;
    }
    if (path === "/live") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
      return;
    }
    try {
      await opts.collect?.();
    } catch (e) {
      opts.onError?.(e as Error);
    }
    try {
      const body = await registry.metrics();
      res.writeHead(200, { "content-type": registry.contentType }).end(body);
    } catch (e) {
      opts.onError?.(e as Error);
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
