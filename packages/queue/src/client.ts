import { JobType } from "@codesentra/core";
import { currentTraceparent } from "@codesentra/telemetry";
import { PgBoss } from "pg-boss";
import {
  HEARTBEAT_SECONDS,
  JOB_SPECS,
  RUN_TYPE_OF,
  type RunJobPayload,
  timeoutFor,
} from "./jobs.js";

export const PGBOSS_SCHEMA = "pgboss";

export interface QueueClient {
  boss: PgBoss;
  /**
   * Enqueues the job for a run. The run id is the job id, so enqueueing the same run
   * twice is a no-op. Returns false when the job already existed.
   */
  enqueue(type: JobType, payload: RunJobPayload): Promise<boolean>;
  stop(): Promise<void>;
}

export interface QueueClientOptions {
  /** Create every queue on start (idempotent). Workers and the API both do this. */
  ensureQueues?: boolean;
  env?: Record<string, string | undefined>;
  /** Base retry delay in seconds (exponential backoff on top). Default 2. */
  retryDelaySeconds?: number;
  onError?: (e: Error) => void;
  /** Connections this process may open for the queue, besides its database pool. */
  poolMax?: number;
  /** How often this process looks for expired jobs and lost workers. Default 30 s. */
  superviseIntervalSeconds?: number;
}

const FAIR_EPOCH_MS = Date.UTC(2026, 0, 1);
/** Beyond this many waiting runs an org's next one is not pushed back further. */
const FAIR_MAX_WAITING = 500;

/**
 * Fair queueing between orgs (ADR 0038). Workers take the highest priority first, and a job's
 * priority is minus the time its turn comes: now, plus the share of time the org's runs that
 * already wait will take. One org's burst of 200 scans is therefore spread out, and another
 * org's single scan goes ahead of most of it. Turns are points in time, so nothing starves:
 * whatever is enqueued after a job's turn has come is behind it.
 */
export function fairPriority(waiting: number, shareSeconds: number, now = Date.now()): number {
  const turn = (now - FAIR_EPOCH_MS) / 1000 + Math.min(waiting, FAIR_MAX_WAITING) * shareSeconds;
  return -Math.round(turn);
}

export async function startQueueClient(
  connectionString: string,
  opts: QueueClientOptions = {},
): Promise<QueueClient> {
  const boss = new PgBoss({
    connectionString,
    schema: PGBOSS_SCHEMA,
    application_name: "codesentra-queue",
    max: opts.poolMax ?? 5,
    superviseIntervalSeconds: opts.superviseIntervalSeconds ?? 30,
    monitorIntervalSeconds: opts.superviseIntervalSeconds ?? 30,
  });
  boss.on("error", (e) => opts.onError?.(e));
  await boss.start();
  if (opts.ensureQueues ?? true) {
    for (const type of JobType.options) {
      const spec = JOB_SPECS[type];
      const options = {
        retryLimit: spec.retryLimit,
        retryBackoff: true,
        retryDelay: opts.retryDelaySeconds ?? 2,
        expireInSeconds: timeoutFor(type, opts.env),
        heartbeatSeconds: HEARTBEAT_SECONDS,
      };
      if (await boss.getQueue(type)) await boss.updateQueue(type, options);
      else await boss.createQueue(type, options);
    }
  }
  /** The org's other runs of this type that have not started. */
  const waiting = async (type: JobType, payload: RunJobPayload): Promise<number> => {
    const runType = RUN_TYPE_OF[type];
    if (!runType) return 0;
    const { rows } = await boss.getDb().executeSql(
      `select count(*)::int as n from (
         select 1 from public.runs
          where org_id = $1 and status = 'queued' and type = $2 and id <> $3
          limit ${FAIR_MAX_WAITING}) w`,
      [payload.orgId, runType, payload.runId],
    );
    return (rows[0] as { n: number } | undefined)?.n ?? 0;
  };
  return {
    boss,
    async enqueue(type, payload) {
      const traceparent = payload.traceparent ?? currentTraceparent();
      const data = JOB_SPECS[type].payload.parse({
        ...payload,
        ...(traceparent ? { traceparent } : {}),
      });
      const priority = fairPriority(await waiting(type, data), JOB_SPECS[type].fairShareSeconds);
      const id = await boss.send(type, data, { id: data.runId, priority });
      return id !== null;
    },
    async stop() {
      await boss.stop({ graceful: true, timeout: 5_000 });
    },
  };
}
