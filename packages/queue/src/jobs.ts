import type { JobType, RunType } from "@codesentra/core";
import { z } from "zod";

/** Every job refers to exactly one run; the run id is also the pg-boss job id (idempotency). */
export const RunJobPayload = z.object({
  runId: z.uuid(),
  orgId: z.uuid(),
  /** W3C traceparent of the enqueuer, so the job's spans join its trace (Section 19). */
  traceparent: z
    .string()
    .regex(/^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/)
    .optional(),
});
export type RunJobPayload = z.infer<typeof RunJobPayload>;

export interface JobSpec {
  payload: z.ZodType<RunJobPayload>;
  /** Hard timeout; pg-boss expires the attempt and the handler's signal aborts. */
  timeoutSeconds: number;
  retryLimit: number;
  /**
   * What one queued job counts for in fair queueing: roughly how long it takes. A run waits
   * behind other orgs' runs for about this long per job its own org already has waiting.
   */
  fairShareSeconds: number;
}

const minutes = (n: number) => n * 60;

/** Section 5: max 3 retries with exponential backoff; per-type hard timeouts. */
export const JOB_SPECS: Record<JobType, JobSpec> = {
  "scan.run": {
    payload: RunJobPayload,
    timeoutSeconds: minutes(15),
    retryLimit: 3,
    fairShareSeconds: 180,
  },
  "scan.incremental": {
    payload: RunJobPayload,
    timeoutSeconds: minutes(15),
    retryLimit: 3,
    fairShareSeconds: 180,
  },
  "pulse.run": {
    payload: RunJobPayload,
    timeoutSeconds: minutes(2),
    retryLimit: 3,
    fairShareSeconds: 30,
  },
  "link.run": {
    payload: RunJobPayload,
    timeoutSeconds: minutes(5),
    retryLimit: 3,
    fairShareSeconds: 10,
  },
  "issue.recheck": {
    payload: RunJobPayload,
    timeoutSeconds: minutes(2),
    retryLimit: 3,
    fairShareSeconds: 30,
  },
  "schedule.tick": {
    payload: RunJobPayload,
    timeoutSeconds: minutes(1),
    retryLimit: 3,
    fairShareSeconds: 5,
  },
  "system.diagnostic": {
    payload: RunJobPayload,
    timeoutSeconds: minutes(1),
    retryLimit: 3,
    fairShareSeconds: 5,
  },
};

/** The run each job executes: how many of an org's runs of this type already wait. */
export const RUN_TYPE_OF: Record<JobType, RunType | null> = {
  "scan.run": "scan",
  "scan.incremental": "scan",
  "pulse.run": "pulse",
  "link.run": "link",
  "issue.recheck": "recheck",
  "schedule.tick": null,
  "system.diagnostic": "diagnostic",
};

/** The job that executes a run whose own job was never enqueued. */
export const JOB_TYPE_OF: Record<RunType, JobType> = {
  scan: "scan.run",
  pulse: "pulse.run",
  link: "link.run",
  recheck: "issue.recheck",
  diagnostic: "system.diagnostic",
};

/**
 * A worker that has not been heard from for this long is gone (crash, lost node, blocked
 * process) and its job goes back to the queue, instead of waiting out the whole job timeout.
 */
export const HEARTBEAT_SECONDS = 60;
export const HEARTBEAT_REFRESH_SECONDS = 15;

/** Timeouts are configurable per deployment: JOB_TIMEOUT_<TYPE> in seconds, e.g. JOB_TIMEOUT_SCAN_RUN=1200. */
export function timeoutFor(
  type: JobType,
  env: Record<string, string | undefined> = process.env,
): number {
  const key = `JOB_TIMEOUT_${type.replace(/\./g, "_").toUpperCase()}`;
  const raw = env[key];
  if (raw === undefined || raw === "") return JOB_SPECS[type].timeoutSeconds;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`${key} must be a positive integer number of seconds`);
  return n;
}
