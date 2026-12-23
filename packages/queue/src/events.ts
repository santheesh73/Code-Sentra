import { RunStatus, RunStepStatus } from "@codesentra/core";
import type { TenantTx } from "@codesentra/db";
import { sql } from "drizzle-orm";
import pg from "pg";
import { z } from "zod";

export const RUN_EVENTS_CHANNEL = "cs_run_events";

export const RunEvent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("run"),
    runId: z.uuid(),
    orgId: z.uuid(),
    status: RunStatus,
    at: z.string(),
  }),
  z.object({
    kind: z.literal("step"),
    runId: z.uuid(),
    orgId: z.uuid(),
    step: z.string(),
    status: RunStepStatus,
    at: z.string(),
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;

type EventInput =
  | { kind: "run"; runId: string; orgId: string; status: RunStatus }
  | { kind: "step"; runId: string; orgId: string; step: string; status: RunStepStatus };

/**
 * Publishes a progress event with pg_notify. Called inside the transaction that
 * changed the row, so listeners are notified only once the change is committed and
 * never see a state the database does not have. Payloads carry ids and statuses only.
 */
export async function publishRunEvent(tx: TenantTx, event: EventInput): Promise<void> {
  const payload = JSON.stringify({ ...event, at: new Date().toISOString() });
  await tx.execute(sql`select pg_notify(${RUN_EVENTS_CHANNEL}, ${payload})`);
}

export interface RunEventListener {
  /**
   * Subscribe to one run's events. Returns an unsubscribe function. `onResync` is called after
   * the connection was lost and restored: events in between are gone, so re-read the state.
   */
  subscribe(runId: string, onEvent: (e: RunEvent) => void, onResync?: () => void): () => void;
  close(): Promise<void>;
}

/**
 * One LISTEN connection per process, fanned out to subscribers by run id.
 * Reconnects with backoff, then calls every subscriber's `onResync`, because NOTIFY is not
 * replayed.
 */
export async function createRunEventListener(
  connectionString: string,
  opts: { onError?: (e: Error) => void; onReconnect?: () => void } = {},
): Promise<RunEventListener> {
  interface Subscriber {
    onEvent: (e: RunEvent) => void;
    onResync?: () => void;
  }
  const subscribers = new Map<string, Set<Subscriber>>();
  let client: pg.Client | null = null;
  let closed = false;
  let attempt = 0;

  const dispatch = (raw: string | undefined) => {
    if (!raw) return;
    let parsed: RunEvent;
    try {
      parsed = RunEvent.parse(JSON.parse(raw));
    } catch (e) {
      opts.onError?.(new Error(`invalid run event: ${(e as Error).message}`));
      return;
    }
    for (const sub of subscribers.get(parsed.runId) ?? []) sub.onEvent(parsed);
  };

  const connect = async (): Promise<void> => {
    const c = new pg.Client({
      connectionString,
      application_name: "codesentra-run-events",
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
    });
    c.on("notification", (msg) => {
      if (msg.channel === RUN_EVENTS_CHANNEL) dispatch(msg.payload);
    });
    c.on("error", (e) => {
      opts.onError?.(e);
      void reconnect();
    });
    await c.connect();
    await c.query(`LISTEN ${RUN_EVENTS_CHANNEL}`);
    client = c;
    attempt = 0;
  };

  let reconnecting = false;
  const reconnect = async () => {
    // One lost connection can report several errors; each must not start its own loop.
    if (reconnecting) return;
    reconnecting = true;
    const old = client;
    client = null;
    old?.removeAllListeners();
    old?.on("error", () => {}); // a late error without a listener would end the process
    await old?.end().catch(() => {});
    while (!closed) {
      attempt++;
      await new Promise((r) => setTimeout(r, Math.min(30_000, 250 * 2 ** attempt)));
      try {
        await connect();
        reconnecting = false;
        opts.onReconnect?.();
        for (const set of [...subscribers.values()]) for (const sub of [...set]) sub.onResync?.();
        return;
      } catch (e) {
        opts.onError?.(e as Error);
      }
    }
  };

  await connect();

  return {
    subscribe(runId, onEvent, onResync) {
      const sub: Subscriber = { onEvent, onResync };
      let set = subscribers.get(runId);
      if (!set) {
        set = new Set();
        subscribers.set(runId, set);
      }
      set.add(sub);
      return () => {
        set?.delete(sub);
        if (set?.size === 0 && subscribers.get(runId) === set) subscribers.delete(runId);
      };
    },
    async close() {
      closed = true;
      subscribers.clear();
      await client?.end().catch(() => {});
    },
  };
}
