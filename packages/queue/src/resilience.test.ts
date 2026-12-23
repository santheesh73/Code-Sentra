import { createRun, getRunWithSteps, schema as s } from "@codesentra/db";
import { startTestDatabase, type TestDatabase } from "@codesentra/db/testing";
import { registry } from "@codesentra/telemetry/metrics";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fairPriority, type QueueClient, startQueueClient } from "./client.js";
import { createRunEventListener } from "./events.js";
import { type JobHandler, startWorker } from "./worker.js";

/** What a scaled, frequently deployed fleet must survive (ADR 0038). */
let t: TestDatabase;
let queue: QueueClient;
const clients: QueueClient[] = [];
let orgA: { orgId: string; projectId: string };
let orgB: { orgId: string; projectId: string };

async function newOrg(slug: string) {
  const [o] = await t.db.system.insert(s.organizations).values({ name: slug, slug }).returning();
  const orgId = o!.id;
  const [p] = await t.db.system.insert(s.projects).values({ orgId, name: "shop" }).returning();
  return { orgId, projectId: p!.id };
}

beforeAll(async () => {
  t = await startTestDatabase();
  queue = await startQueueClient(t.url, { retryDelaySeconds: 1 });
  [orgA, orgB] = await Promise.all([newOrg("res-a"), newOrg("res-b")]);
}, 120_000);
afterAll(async () => {
  await Promise.all([...clients, queue].map((c) => c?.stop()));
  await t?.stop();
});

/** Another process of the fleet: its own queue client and pool. */
async function replica(): Promise<QueueClient> {
  const c = await startQueueClient(t.url, { retryDelaySeconds: 1, ensureQueues: false });
  clients.push(c);
  return c;
}

type RunInput = Partial<Parameters<typeof createRun>[1]>;
async function newRun(o = orgA, input: RunInput = {}): Promise<string> {
  const { run } = await t.db.withOrg(o.orgId, (tx) =>
    createRun(tx, { ...o, type: "diagnostic", trigger: "manual", steps: ["work"], ...input }),
  );
  return run.id;
}
const read = async (id: string, o = orgA) => {
  const r = await t.db.withOrg(o.orgId, (tx) => getRunWithSteps(tx, id));
  return { status: r?.run.status, error: r?.run.error, steps: r?.steps.map((x) => x.status) };
};
const age = (id: string, interval: string) =>
  t.db.system.execute(
    sql`update runs set created_at = now() - ${interval}::interval where id = ${id}`,
  );
const jobState = async (id: string) =>
  (await t.db.system.execute<{ state: string }>(sql`select state from pgboss.job where id = ${id}`))
    .rows[0]?.state;
const done: JobHandler = async (ctx) => {
  await ctx.step("work", async () => ({ status: "done" }));
};

describe("a worker that shuts down in the middle of a job", () => {
  it.each([
    ["stops when its signal aborts", true],
    ["ignores the signal", false],
  ])(
    "hands it back within its grace, and another worker completes the run (handler %s)",
    async (_name, cooperative) => {
      let begun!: () => void;
      const started = new Promise<void>((r) => {
        begun = r;
      });
      let release!: () => void;
      const released = new Promise<void>((r) => {
        release = r;
      });
      const first = await startWorker({
        db: t.db,
        queue: await replica(),
        stopGraceMs: 300,
        handlers: {
          "system.diagnostic": async (ctx) => {
            await ctx.step("work", async ({ signal }) => {
              begun();
              await new Promise<void>((resolve, reject) => {
                if (cooperative) signal.addEventListener("abort", () => reject(signal.reason));
                void released.then(resolve);
              });
              return { status: "done" };
            });
          },
        },
      });
      const id = await newRun();
      await queue.enqueue("system.diagnostic", { runId: id, orgId: orgA.orgId });
      await started;

      const t0 = Date.now();
      await first.stop();
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(await jobState(id)).toBe("retry");
      // Not failed by the attempt that was cut short: the run is still to be done.
      expect(await read(id)).toMatchObject({ status: "running", error: null });

      const second = await startWorker({
        db: t.db,
        queue: await replica(),
        handlers: { "system.diagnostic": done },
      });
      await expect.poll(async () => (await read(id)).status, { timeout: 15_000 }).toBe("succeeded");
      // The first attempt wakes up late; what it reports no longer counts.
      release();
      await new Promise((r) => setTimeout(r, 300));
      expect(await read(id)).toEqual({ status: "succeeded", error: null, steps: ["done"] });
      await second.stop();
    },
    40_000,
  );

  it("lets a job that finishes in time finish", async () => {
    let begun!: () => void;
    const started = new Promise<void>((r) => {
      begun = r;
    });
    const worker = await startWorker({
      db: t.db,
      queue: await replica(),
      handlers: {
        "system.diagnostic": async (ctx) => {
          begun();
          await new Promise((r) => setTimeout(r, 500));
          await done(ctx);
        },
      },
    });
    const id = await newRun();
    await queue.enqueue("system.diagnostic", { runId: id, orgId: orgA.orgId });
    await started;
    await worker.stop();
    expect(await read(id)).toMatchObject({ status: "succeeded" });
  }, 30_000);
});

describe("a worker that disappears", () => {
  it("loses its job after missed heartbeats, long before the job's timeout", async () => {
    const id = await newRun(orgA, { type: "scan" });
    await queue.enqueue("scan.run", { runId: id, orgId: orgA.orgId });
    // A process that claimed the job and died: nothing sends heartbeats for it.
    const [job] = await queue.boss.fetch("scan.run");
    expect(job?.id).toBe(id);
    await t.db.system.execute(
      sql`update pgboss.job set heartbeat_on = now() - interval '61 seconds' where id = ${id}`,
    );
    await queue.boss.supervise("scan.run");
    expect(await jobState(id)).toBe("retry");
    const worker = await startWorker({
      db: t.db,
      queue: await replica(),
      handlers: { "scan.run": done },
    });
    await expect.poll(async () => (await read(id)).status, { timeout: 15_000 }).toBe("succeeded");
    await worker.stop();
  }, 40_000);

  it("stops writing the run once the queue has given its job to another worker", async () => {
    let attempts = 0;
    let firstEnded!: (e: unknown) => void;
    const ended = new Promise<unknown>((r) => {
      firstEnded = r;
    });
    const worker = await startWorker({
      db: t.db,
      queue: await replica(),
      handlers: {
        "system.diagnostic": async (ctx) => {
          if (++attempts > 1) return done(ctx);
          try {
            await ctx.step("work", async ({ signal }) => {
              // As the supervisor does when this process stalls past its heartbeat.
              await queue.boss.fail("system.diagnostic", ctx.payload.runId, { message: "lost" });
              await new Promise((r) => signal.addEventListener("abort", r));
              return { status: "failed", error: "stale attempt" };
            });
            firstEnded("the stale step was recorded");
          } catch (e) {
            firstEnded((e as Error).name);
            throw e;
          }
        },
      },
    });
    const id = await newRun();
    await queue.enqueue("system.diagnostic", { runId: id, orgId: orgA.orgId });
    expect(await ended).toBe("JobLost");
    await expect.poll(async () => (await read(id)).status, { timeout: 15_000 }).toBe("succeeded");
    expect(await read(id)).toEqual({ status: "succeeded", error: null, steps: ["done"] });
    await worker.stop();
  }, 60_000);
});

describe("a run whose job was never enqueued", () => {
  it("is enqueued by the sweep, once, and completes", async () => {
    const worker = await startWorker({
      db: t.db,
      queue: await replica(),
      handlers: { "system.diagnostic": done },
    });
    const id = await newRun();
    // The enqueuer may still be about to do it.
    expect(await worker.sweep()).toBe(0);
    await age(id, "3 minutes");
    expect(await worker.sweep()).toBe(1);
    expect(await worker.sweep()).toBe(0);
    await expect.poll(async () => (await read(id)).status, { timeout: 15_000 }).toBe("succeeded");
    await worker.stop();
  }, 30_000);

  it("is failed with the reason when it is too old to start", async () => {
    const worker = await startWorker({ db: t.db, queue: await replica(), handlers: {} });
    const id = await newRun();
    await age(id, "25 hours");
    expect(await worker.sweep()).toBe(1);
    expect(await read(id)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/never started/),
      steps: ["skipped"],
    });
    await worker.stop();
  });

  it("starts a Link run whose start was lost, but not before its children finish", async () => {
    const worker = await startWorker({ db: t.db, queue: await replica(), handlers: {} });
    const link = await newRun(orgA, { type: "link" });
    const child = await newRun(orgA, { type: "pulse", parentRunId: link });
    await queue.boss.send("pulse.run", {}, { id: child }); // the child has its job
    await age(link, "3 minutes");
    expect(await worker.sweep()).toBe(0);
    await t.db.system.execute(sql`update runs set status = 'succeeded' where id = ${child}`);
    expect(await worker.sweep()).toBe(1);
    expect(await jobState(link)).toBe("created");
    await worker.stop();
  });
});

describe("fair queueing", () => {
  it("runs another org's job ahead of one org's burst, without starving the burst", async () => {
    const order: string[] = [];
    const burst: string[] = [];
    for (let i = 0; i < 12; i++) burst.push(await newRun(orgA, { type: "recheck" }));
    for (const runId of burst) await queue.enqueue("issue.recheck", { runId, orgId: orgA.orgId });
    const single = await newRun(orgB, { type: "recheck" });
    await queue.enqueue("issue.recheck", { runId: single, orgId: orgB.orgId });
    const worker = await startWorker({
      db: t.db,
      queue: await replica(),
      concurrency: 1,
      handlers: {
        "issue.recheck": async (ctx) => {
          order.push(ctx.payload.runId);
          await done(ctx);
        },
      },
    });
    await expect.poll(() => order.length, { timeout: 40_000 }).toBe(13);
    expect(order.indexOf(single)).toBeLessThanOrEqual(1);
    expect(new Set(order)).toEqual(new Set([...burst, single]));
    await worker.stop();
  }, 60_000);

  it("orders turns by time, so a job that has waited is ahead of any newer one", () => {
    const now = Date.UTC(2026, 5, 1);
    expect(fairPriority(0, 180, now)).toBeGreaterThan(fairPriority(1, 180, now));
    // Tenth in its org's burst, 31 minutes later: ahead of a newcomer with nothing waiting.
    expect(fairPriority(10, 180, now)).toBeGreaterThan(fairPriority(0, 180, now + 31 * 60_000));
    // Fits the queue's 32-bit column for decades.
    expect(fairPriority(1e9, 180, Date.UTC(2070, 0, 1))).toBeGreaterThan(-(2 ** 31));
  });
});

describe("run events", () => {
  it("tells subscribers to re-read after the connection was lost", async () => {
    const errors: string[] = [];
    const listener = await createRunEventListener(t.url, {
      onError: (e) => errors.push(e.message),
    });
    let resyncs = 0;
    const off = listener.subscribe(
      crypto.randomUUID(),
      () => {},
      () => resyncs++,
    );
    const kill = () =>
      t.db.system.execute(
        sql`select pg_terminate_backend(pid) from pg_stat_activity
            where application_name = 'codesentra-run-events' and datname = current_database()`,
      );
    await kill();
    await expect.poll(() => resyncs, { timeout: 10_000 }).toBe(1);
    await kill();
    await expect.poll(() => resyncs, { timeout: 10_000 }).toBe(2);
    off();
    await listener.close();
  }, 30_000);
});

describe("job metrics", () => {
  it("counts outcomes by job type, with no ids in any label", async () => {
    const text = await registry.metrics();
    expect(text).toMatch(/cs_job_total\{job_type="system.diagnostic",outcome="succeeded"\} [1-9]/);
    expect(text).toMatch(
      /cs_job_total\{job_type="system.diagnostic",outcome="handed_back"\} [1-9]/,
    );
    expect(text).toMatch(/cs_runs_recovered_total\{action="enqueued"\} 2/);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
});
