import { sql } from "drizzle-orm";
import type { Database } from "../client.js";

export interface RetentionResult {
  deletedRuns: number;
}

/**
 * Data retention (Section 20). Deletes runs older than `days` whose removal cannot harm issue
 * history: a terminal status, not referenced by any issue (first/last/resolved run), and with
 * no child runs (so a Link run and its children are only pruned once the whole family ages
 * out as leaves). Evidence and findings cascade from the run (composite FKs). Object-storage
 * artifacts (snapshots, screenshots) expire through the bucket's own lifecycle policy — see
 * docs/deployment.md. `days <= 0` disables retention and is a no-op.
 *
 * Runs as the maintenance connection across every org; it is the one job that is intentionally
 * cross-tenant, like the stuck-job reaper.
 *
 * Deletes in small committed batches (ADR 0038): one statement for a large backlog holds its
 * locks for its whole run and is lost entirely if it passes the statement timeout, so the
 * backlog would only grow. A sweep that stops early keeps what it deleted.
 */
export async function pruneExpiredRuns(
  db: Database,
  days: number,
  opts: { batchSize?: number; maxRuns?: number } = {},
): Promise<RetentionResult> {
  if (!Number.isFinite(days) || days <= 0) return { deletedRuns: 0 };
  const batchSize = opts.batchSize ?? 1_000;
  const prunable = sql`
        r.created_at < now() - make_interval(days => ${days})
    and r.status in ('succeeded', 'failed', 'partial')
    and not exists (select 1 from issues i where i.first_seen_run_id = r.id)
    and not exists (select 1 from issues i where i.last_seen_run_id = r.id)
    and not exists (select 1 from issues i where i.resolved_run_id = r.id)
    and not exists (select 1 from runs c where c.parent_run_id = r.id)`;
  // Chosen once, so a parent whose children go in this sweep waits for the next one.
  const candidates = await db.system.execute<{ id: string }>(sql`
    select r.id from runs r where ${prunable}
    order by r.created_at limit ${opts.maxRuns ?? 100_000}`);
  const ids = candidates.rows.map((r) => r.id);
  let deletedRuns = 0;
  for (let i = 0; i < ids.length; i += batchSize) {
    // Checked again: an issue may have started to refer to the run since. Rows another
    // replica's sweep holds are left to it.
    const res = await db.system.execute<{ id: string }>(sql`
      delete from runs where id in (
        select r.id from runs r
        where r.id = any(${sql.param(ids.slice(i, i + batchSize))}::uuid[]) and ${prunable}
        for update of r skip locked)
      returning id`);
    deletedRuns += res.rows.length;
  }
  return { deletedRuns };
}
