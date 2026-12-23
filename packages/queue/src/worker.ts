import type { JobType, RunStepStatus, RunType } from "@codesentra/core";
import {
  childRuns,
  type Database,
  failRun,
  finishRun,
  finishStep,
  getRunWithSteps,
  markRunRunning,
  type RunWithSteps,
  type StepOutcome,
  schema,
  startStep,
  type TenantTx,
} from "@codesentra/db";
import { reportError, withSpan, withTraceparent } from "@codesentra/telemetry";
import { gapCause, metrics } from "@codesentra/telemetry/metrics";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { JobWithMetadata } from "pg-boss";
import type { QueueClient } from "./client.js";
import { publishRunEvent } from "./events.js";
import { HEARTBEAT_REFRESH_SECONDS, JOB_SPECS, JOB_TYPE_OF, type RunJobPayload } from "./jobs.js";

export interface StepContext {
  signal: AbortSignal;
  run: RunWithSteps;
}

/** A step returns its outcome; throwing marks the step (and run) failed. */
export type StepFn = (ctx: StepContext) => Promise<StepOutcome>;

export interface JobContext {
  db: Database;
  payload: RunJobPayload;
  run: RunWithSteps;
  signal: AbortSignal;
  /** When the job was enqueued; lets steps measure queue latency. */
  enqueuedAt: Date;
  attempt: number;
  /** Runs one declared step: marks it running, records its outcome, emits progress. */
  step(name: string, fn: StepFn): Promise<StepOutcome>;
  /** For work whose phases are reported by a callee (e.g. Pulse check groups). */
  beginStep(name: string): Promise<void>;
  endStep(name: string, outcome: StepOutcome): Promise<void>;
}

export type JobHandler = (ctx: JobContext) => Promise<void>;

export interface Logger {
  info(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface WorkerOptions {
  db: Database;
  queue: QueueClient;
  handlers: Partial<Record<JobType, JobHandler>>;
  concurrency?: number;
  log?: Logger;
  /** How often to reconcile runs whose jobs died without the handler finishing. */
  sweepIntervalMs?: number;
  /**
   * How long `stop()` lets running jobs finish before it hands them back to the queue for
   * another worker. Must leave room for the rest of the shutdown (25 s in all). Default 12 s.
   */
  stopGraceMs?: number;
}

export interface Worker {
  stop(): Promise<void>;
  /** Runs one reconciliation pass now (exposed for tests). */
  sweep(): Promise<number>;
}

const silent: Logger = { info() {}, error() {} };
/** How long an aborted handler gets to notice before `stop()` goes on without it. */
const ABORT_GRACE_MS = 2_000;
/** Enqueueing follows the commit within moments; a run still without a job after this lost it. */
const LOST_JOB_AFTER = "2 minutes";
/** Older than this, a run without a job is reported failed instead of started out of the blue. */
const LOST_JOB_EXPIRES = "24 hours";

/**
 * This worker no longer owns the job: it was handed back at shutdown, or the queue gave it to
 * another worker after missing heartbeats. Whoever runs it next writes the run's state, so
 * this attempt must stop writing it.
 */
class JobLost extends Error {
  constructor(why: string) {
    super(`this worker no longer owns the job: ${why}`);
    this.name = "JobLost";
  }
}

const TERMINAL = new Set(["succeeded", "failed", "partial"]);

/**
 * Job-completion hook (Section 5): when a run that feeds a Link run finishes, and every
 * sibling has finished too, enqueue the Link run. The job id is the run id, so siblings
 * finishing at the same moment enqueue it once (ADR 0019).
 */
export async function startLinkIfReady(
  db: Database,
  queue: QueueClient,
  orgId: string,
  runId: string,
): Promise<boolean> {
  const parent = await db.withOrg(orgId, async (tx) => {
    const [r] = await tx
      .select({ parent: schema.runs.parentRunId })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));
    if (!r?.parent) return null;
    const [p] = await tx.select().from(schema.runs).where(eq(schema.runs.id, r.parent));
    if (p?.type !== "link" || p.status !== "queued") return null;
    const kids = await childRuns(tx, p.id);
    return kids.length > 0 && kids.every((k) => TERMINAL.has(k.status)) ? p : null;
  });
  if (!parent) return false;
  await queue.enqueue("link.run", { runId: parent.id, orgId });
  return true;
}

async function emitStep(
  db: Database,
  p: RunJobPayload,
  step: string,
  change: (tx: TenantTx) => Promise<unknown>,
  status: RunStepStatus,
): Promise<void> {
  await db.withOrg(p.orgId, async (tx) => {
    await change(tx);
    await publishRunEvent(tx, { kind: "step", runId: p.runId, orgId: p.orgId, step, status });
  });
}

export async function startWorker(opts: WorkerOptions): Promise<Worker> {
  const { db, queue } = opts;
  const log = opts.log ?? silent;
  /** Jobs whose handlers are running, so `stop()` can hand them back. */
  const active = new Map<
    string,
    { type: JobType; job: JobWithMetadata<unknown>; abort: AbortController }
  >();

  // Link still runs when a child failed: it records what is missing (Section 5).
  const afterFinish = async (orgId: string, runId: string) => {
    try {
      await startLinkIfReady(db, queue, orgId, runId);
    } catch (e) {
      log.error({ runId, err: (e as Error).message }, "could not start the Link run");
    }
  };

  const runJob = (type: JobType, handler: JobHandler, job: JobWithMetadata<unknown>) => {
    const traceparent = (job.data as { traceparent?: string } | null)?.traceparent;
    return withTraceparent(traceparent, () =>
      withSpan(
        `job ${type}`,
        {
          "codesentra.job": type,
          "codesentra.run_id": String((job.data as { runId?: string } | null)?.runId ?? ""),
          "codesentra.attempt": job.retryCount + 1,
        },
        () => runJobInSpan(type, handler, job),
      ),
    );
  };

  const runJobInSpan = async (
    type: JobType,
    handler: JobHandler,
    job: JobWithMetadata<unknown>,
  ) => {
    const payload = JOB_SPECS[type].payload.parse(job.data);
    const started = await db.withOrg(payload.orgId, async (tx) => {
      const ok = await markRunRunning(tx, payload.runId);
      if (ok) await publishRunEvent(tx, { kind: "run", ...payload, status: "running" });
      return ok;
    });
    if (!started) {
      log.info(
        { runId: payload.runId, type },
        "run is not runnable (already finished); skipping job",
      );
      return;
    }
    const run = await db.withOrg(payload.orgId, (tx) => getRunWithSteps(tx, payload.runId));
    if (!run) throw new Error(`run ${payload.runId} disappeared`);

    const startedAt = performance.now();
    if (job.retryCount === 0)
      metrics.jobWait.observe(
        { job_type: type },
        Math.max(0, (Date.now() - job.createdOn.getTime()) / 1000),
      );
    const finished = (outcome: string) => {
      metrics.jobs.inc({ job_type: type, outcome });
      metrics.jobDuration.observe({ job_type: type }, (performance.now() - startedAt) / 1000);
    };
    const handBack = new AbortController();
    const signal = AbortSignal.any([job.signal, handBack.signal]);
    active.set(job.id, { type, job, abort: handBack });
    /** pg-boss gives a reason only when the claim is gone; a timeout aborts without one. */
    const lost = (): JobLost | null => {
      if (handBack.signal.aborted) return new JobLost("the worker is shutting down");
      const why = job.signal.aborted ? (job.signal.reason as Error | undefined) : undefined;
      return why instanceof Error && why.name !== "AbortError" ? new JobLost(why.message) : null;
    };
    const owned = () => {
      const gone = lost();
      if (gone) throw gone;
    };
    const countGap = (step: string, o: StepOutcome) => {
      if (o.status === "skipped")
        metrics.stepGaps.inc({ job_type: type, step, cause: gapCause(o.gapReason) });
    };

    const declared = (name: string) => {
      if (!run.steps.some((s) => s.name === name)) throw new Error(`undeclared step ${name}`);
    };
    const ctx: JobContext = {
      db,
      payload,
      run,
      signal,
      enqueuedAt: job.createdOn,
      attempt: job.retryCount + 1,
      async beginStep(name) {
        declared(name);
        owned();
        await emitStep(db, payload, name, (tx) => startStep(tx, payload.runId, name), "running");
      },
      async endStep(name, outcome) {
        declared(name);
        owned();
        await emitStep(
          db,
          payload,
          name,
          (tx) => finishStep(tx, payload.runId, name, outcome),
          outcome.status,
        );
        countGap(name, outcome);
      },
      async step(name, fn) {
        declared(name);
        owned();
        await emitStep(db, payload, name, (tx) => startStep(tx, payload.runId, name), "running");
        const outcome = await withSpan(
          `step ${name}`,
          { "codesentra.run_id": payload.runId, "codesentra.step": name },
          async (span): Promise<StepOutcome> => {
            let o: StepOutcome;
            try {
              if (signal.aborted) throw new Error("job timed out before the step started");
              o = await fn({ signal, run });
            } catch (e) {
              o = { status: "failed", error: (e as Error).message || String(e) };
            }
            span.setAttribute("codesentra.step_status", o.status);
            if (o.status === "skipped") span.setAttribute("codesentra.gap_reason", o.gapReason);
            return o;
          },
        );
        // An aborted step ends as an error; that is not the step's result.
        owned();
        await emitStep(
          db,
          payload,
          name,
          (tx) => finishStep(tx, payload.runId, name, outcome),
          outcome.status,
        );
        countGap(name, outcome);
        return outcome;
      },
    };

    try {
      await handler(ctx);
      owned();
      const unfinished = await db.withOrg(payload.orgId, async (tx) => {
        const r = await getRunWithSteps(tx, payload.runId);
        return (r?.steps ?? []).filter((s) => s.status === "pending" || s.status === "running");
      });
      if (unfinished.length > 0) {
        throw new Error(
          `handler returned with unfinished steps: ${unfinished.map((s) => s.name).join(", ")}`,
        );
      }
      const status = await db.withOrg(payload.orgId, async (tx) => {
        const final = await finishRun(tx, payload.runId);
        await publishRunEvent(tx, { kind: "run", ...payload, status: final });
        return final;
      });
      finished(status);
      await afterFinish(payload.orgId, payload.runId);
    } catch (e) {
      const gone = lost();
      if (gone) {
        // The queue already has the job back. If this was its last attempt, the queue records it
        // as failed and the sweep fails the run.
        finished("handed_back");
        log.info(
          { runId: payload.runId, type, reason: gone.message },
          "job left to another worker",
        );
        throw gone;
      }
      const finalAttempt = job.retryCount >= job.retryLimit;
      log.error(
        {
          runId: payload.runId,
          type,
          attempt: ctx.attempt,
          finalAttempt,
          err: (e as Error).message,
        },
        "job failed",
      );
      if (finalAttempt) {
        reportError(e, { job: type, run_id: payload.runId });
        await db.withOrg(payload.orgId, async (tx) => {
          await failRun(tx, payload.runId, (e as Error).message);
          await publishRunEvent(tx, { kind: "run", ...payload, status: "failed" });
        });
        await afterFinish(payload.orgId, payload.runId);
      }
      finished(finalAttempt ? "failed" : "retried");
      throw e;
    } finally {
      active.delete(job.id);
    }
  };

  for (const [type, handler] of Object.entries(opts.handlers) as [JobType, JobHandler][]) {
    await queue.boss.work(
      type,
      {
        includeMetadata: true,
        batchSize: 1,
        localConcurrency: opts.concurrency ?? 2,
        pollingIntervalSeconds: 0.5,
        heartbeatRefreshSeconds: HEARTBEAT_REFRESH_SECONDS,
      },
      async (jobs: JobWithMetadata<unknown>[]) => {
        for (const job of jobs) await runJob(type, handler, job);
      },
    );
  }

  const failLost = async (orgId: string, runId: string, reason: string): Promise<boolean> => {
    const changed = await db.withOrg(orgId, async (tx) => {
      const [r] = await tx
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(and(eq(schema.runs.id, runId), inArray(schema.runs.status, ["queued", "running"])))
        .for("update");
      if (!r) return false;
      await failRun(tx, runId, reason);
      await publishRunEvent(tx, { kind: "run", runId, orgId, status: "failed" });
      return true;
    });
    if (changed) {
      metrics.recovered.inc({ action: "failed" });
      await afterFinish(orgId, runId);
    }
    return changed;
  };

  /**
   * Makes the runs agree with the queue, so nothing stays pending forever:
   * - A process crash or an expired final attempt leaves the run "running" with no handler
   *   alive; pg-boss records the job as failed, and the run is failed with its reason.
   * - A run is committed before its job is enqueued. A process that dies in between (or a
   *   database blip) leaves it without a job: it is enqueued now, which is a no-op if another
   *   worker's sweep got there first. A Link run waits for its children, so it is enqueued
   *   only when they have all finished.
   */
  const sweep = async (): Promise<number> => {
    let repaired = 0;
    const dead = await db.system.execute<{ id: string; org_id: string; output: unknown }>(sql`
      select r.id, r.org_id, j.output
      from ${schema.runs} r
      join pgboss.job j on j.id = r.id
      where r.status in ('queued', 'running') and j.state = 'failed'
      limit 100`);
    for (const row of dead.rows) {
      const reason = `job failed without finishing the run${row.output ? `: ${JSON.stringify(row.output).slice(0, 500)}` : ""}`;
      if (await failLost(row.org_id, row.id, reason)) repaired++;
    }

    const jobless = await db.system.execute<{
      id: string;
      org_id: string;
      type: RunType;
      expired: boolean;
    }>(sql`
      select r.id, r.org_id, r.type, r.created_at < now() - ${LOST_JOB_EXPIRES}::interval as expired
      from ${schema.runs} r
      where r.status in ('queued', 'running')
        and r.created_at < now() - ${LOST_JOB_AFTER}::interval
        and not exists (select 1 from pgboss.job j where j.id = r.id)
        and (r.type <> 'link' or not exists (
          select 1 from ${schema.runs} c
          where c.parent_run_id = r.id and c.status in ('queued', 'running')))
      order by r.created_at
      limit 100`);
    for (const row of jobless.rows) {
      if (row.expired) {
        const reason = "the run was never started: its job was lost before a worker could take it";
        if (await failLost(row.org_id, row.id, reason)) repaired++;
      } else if (await queue.enqueue(JOB_TYPE_OF[row.type], { runId: row.id, orgId: row.org_id })) {
        repaired++;
        metrics.recovered.inc({ action: "enqueued" });
        log.info({ runId: row.id, type: row.type }, "enqueued a run whose job was lost");
      }
    }
    return repaired;
  };
  const timer = setInterval(() => {
    sweep().catch((e) => log.error({ err: (e as Error).message }, "sweep failed"));
  }, opts.sweepIntervalMs ?? 60_000);
  timer.unref();

  return {
    sweep,
    async stop() {
      clearInterval(timer);
      // Stops fetching at once; settles when the running handlers have returned.
      const drained = Promise.all(
        Object.keys(opts.handlers).map((type) => queue.boss.offWork(type, { wait: true })),
      ).then(() => true);
      const within = (ms: number) =>
        Promise.race([drained, new Promise<false>((r) => setTimeout(() => r(false), ms).unref())]);
      if (await within(opts.stopGraceMs ?? 12_000)) return;
      for (const { type, job, abort } of [...active.values()]) {
        log.info({ runId: job.id, type }, "handing the job back: the worker is shutting down");
        // Stop this attempt's writes first, then let another worker have the job.
        abort.abort();
        await queue.boss
          .fail(type, job, { message: "the worker shut down before the job finished" })
          .catch((e) =>
            log.error({ runId: job.id, err: (e as Error).message }, "hand back failed"),
          );
      }
      await within(ABORT_GRACE_MS);
    },
  };
}
