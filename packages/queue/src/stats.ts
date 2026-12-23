import { JobType } from "@codesentra/core";
import type { Database } from "@codesentra/db";
import { metrics } from "@codesentra/telemetry/metrics";
import { sql } from "drizzle-orm";

const STATES = ["created", "retry", "active", "failed"] as const;

/**
 * Reads the queue's depth, oldest ready job and dead letters into the metrics, for the alerts
 * on backlog and dead letters. Every job type is always present: a missing series cannot alert.
 */
export async function collectQueueMetrics(db: Database): Promise<void> {
  const { rows } = await db.system.execute<{
    name: string;
    state: string;
    n: number;
    age: number | null;
  }>(sql`
    select name, state::text as state, count(*)::int as n,
      (extract(epoch from now() - min(greatest(created_on, start_after))
        filter (where state in ('created', 'retry') and start_after <= now())))::float8 as age
    from pgboss.job
    where state in ('created', 'retry', 'active', 'failed')
    group by name, state`);
  for (const type of JobType.options) {
    const mine = rows.filter((r) => r.name === type);
    for (const state of STATES)
      metrics.queueJobs.set({ job_type: type, state }, mine.find((r) => r.state === state)?.n ?? 0);
    metrics.deadLetters.set({ job_type: type }, mine.find((r) => r.state === "failed")?.n ?? 0);
    metrics.oldestJobAge.set({ job_type: type }, Math.max(0, ...mine.map((r) => r.age ?? 0)));
  }
}
