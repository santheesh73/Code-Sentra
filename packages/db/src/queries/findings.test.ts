import { afterAll, beforeAll, expect, it } from "vitest";
import { schema as s } from "../index.js";
import { startTestDatabase, type TestDatabase } from "../testing.js";
import { listRunFindings, persistRunData } from "./findings.js";
import { createRun } from "./runs.js";

let t: TestDatabase;
beforeAll(async () => {
  t = await startTestDatabase();
}, 120_000);
afterAll(async () => t?.stop());

it("a retried run replaces what the earlier attempt stored, even when both write at once", async () => {
  const [o] = await t.db.system
    .insert(s.organizations)
    .values({ name: "F", slug: "f" })
    .returning();
  const orgId = o!.id;
  const [p] = await t.db.system.insert(s.projects).values({ orgId, name: "shop" }).returning();
  const { run } = await t.db.withOrg(orgId, (tx) =>
    createRun(tx, { orgId, projectId: p!.id, type: "pulse", trigger: "manual", steps: ["render"] }),
  );
  const attempt = () =>
    t.db.withOrg(orgId, (tx) =>
      persistRunData(tx, {
        orgId,
        runId: run.id,
        source: "pulse",
        evidence: [{ key: "e", kind: "render_summary", locator: "https://x", payload: { a: 1 } }],
        findings: [
          {
            code: "MISSING_FAVICON",
            severity: "info",
            evidenceKey: "e",
            locator: "https://x",
            message: "m",
            fingerprint: "f",
          },
        ],
      }),
    );
  const stored = () => t.db.withOrg(orgId, (tx) => listRunFindings(tx, run.id));
  await attempt();
  await attempt();
  expect(await stored()).toHaveLength(1);
  await Promise.all([attempt(), attempt(), attempt()]);
  expect(await stored()).toHaveLength(1);
});
