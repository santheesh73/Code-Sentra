import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createRun } from "@codesentra/db";
import { collectQueueMetrics, publishRunEvent } from "@codesentra/queue";
import { registry, startMetricsServer } from "@codesentra/telemetry/metrics";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { as, ORIGIN, signIn, startTestApi, type TestApi } from "./helpers.js";

/** Running several API replicas behind proxies, through deploys and blips (ADR 0038). */
const PROXY_SECRET = "a-proxy-secret-for-tests-0123456789abcdef";
let api: TestApi;
let owner: string;
let orgId: string;
let projectId: string;
let base: string;

beforeAll(async () => {
  api = await startTestApi({ env: { PROXY_SECRET } });
  owner = await signIn(api, "scale@example.com");
  const me = await api.app.inject({ method: "GET", url: "/v1/me", headers: as(owner) });
  orgId = me.json().organizations[0].id;
  const p = await api.app.inject({
    method: "POST",
    url: "/v1/projects",
    headers: as(owner),
    payload: { org_id: orgId, name: "shop" },
  });
  projectId = p.json().id;
  await api.app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(api.app.server.address() as AddressInfo).port}`;
}, 120_000);
afterAll(() => api.close());

const newRun = () =>
  api.t.db
    .withOrg(orgId, (tx) =>
      createRun(tx, { orgId, projectId, type: "diagnostic", trigger: "manual", steps: ["a"] }),
    )
    .then((r) => r.run.id);

/** Opens a run's stream and collects the statuses it sends. */
async function openStream(runId: string) {
  const res = await fetch(`${base}/v1/runs/${runId}/stream`, { headers: { cookie: owner } });
  expect(res.status).toBe(200);
  const statuses: string[] = [];
  let ended = false;
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>)
      for (const m of decoder.decode(chunk).matchAll(/^data: (.*)$/gm))
        statuses.push(JSON.parse(m[1] ?? "{}").status);
  })()
    .catch(() => {})
    .finally(() => {
      ended = true;
    });
  await expect.poll(() => statuses.length).toBe(1);
  return { statuses, ended: () => ended };
}

const guess = (headers: Record<string, string>) =>
  api.app
    .inject({
      method: "POST",
      url: "/v1/auth/email/verify",
      headers: { ...ORIGIN, ...headers },
      payload: { token: "x".repeat(43) },
    })
    .then((r) => r.statusCode);

describe("rate limits behind proxies", () => {
  it("cannot be escaped by writing X-Forwarded-For entries", async () => {
    const codes: number[] = [];
    // The proxy appends the real address; the caller rotates what stands before it.
    for (let i = 0; i < 40; i++)
      codes.push(await guess({ "x-forwarded-for": `10.9.${i}.1, 203.0.113.7` }));
    expect(codes.slice(0, 30)).not.toContain(429);
    expect(codes.slice(30).every((c) => c === 429)).toBe(true);
    // Another visitor is not affected.
    expect(await guess({ "x-forwarded-for": "203.0.113.8" })).not.toBe(429);
  });

  it("believes the web app's proxy about the browser, and nobody else", async () => {
    const via = (ip: string, secret: string) =>
      guess({
        "x-forwarded-for": "198.51.100.1",
        "x-codesentra-client-ip": ip,
        "x-codesentra-proxy-secret": secret,
      });
    // Visitors through the web app each have their own limit, though its address is the same.
    for (let i = 0; i < 40; i++) expect(await via(`192.0.2.${i}`, PROXY_SECRET)).not.toBe(429);
    // The same headers without the secret count against the address they came from.
    const forged: number[] = [];
    for (let i = 0; i < 31; i++) forged.push(await via(`192.0.2.${100 + i}`, "wrong".repeat(8)));
    expect(forged.at(-1)).toBe(429);
  });
});

describe("run streams", () => {
  it("recover the final state after the event connection was lost", async () => {
    const id = await newRun();
    const stream = await openStream(id);
    await api.t.db.system.execute(
      sql`select pg_terminate_backend(pid) from pg_stat_activity
          where application_name = 'codesentra-run-events' and datname = current_database()`,
    );
    // The run finishes while nobody is listening.
    await api.t.db.system.execute(sql`update runs set status = 'succeeded' where id = ${id}`);
    await expect.poll(stream.ended, { timeout: 10_000 }).toBe(true);
    expect(stream.statuses.at(-1)).toBe("succeeded");
  });

  it("read once for a burst of events, and still show the last change", async () => {
    const id = await newRun();
    const stream = await openStream(id);
    await api.t.db.withOrg(orgId, async (tx) => {
      for (let i = 0; i < 50; i++)
        await publishRunEvent(tx, {
          kind: "step",
          runId: id,
          orgId,
          step: `s${i}`,
          status: "done",
        });
      await tx.execute(sql`update runs set status = 'failed' where id = ${id}`);
    });
    await expect.poll(stream.ended).toBe(true);
    expect(stream.statuses.at(-1)).toBe("failed");
    expect(stream.statuses.length).toBeLessThan(10);
  });
});

describe("health", () => {
  it("/live does not depend on the database; an exhausted pool answers 503, not 500", async () => {
    const small = await startTestApi();
    try {
      // Hold every connection, as a stalled database does.
      const held = await Promise.all(
        Array.from({ length: small.t.db.pool.options.max }, () => small.t.db.pool.connect()),
      );
      small.t.db.pool.options.connectionTimeoutMillis = 200;
      const [live, ready, busy] = await Promise.all(
        ["/live", "/ready", "/v1/me"].map((url) =>
          small.app.inject({
            method: "GET",
            url,
            // Probes carry no session.
            headers: url === "/v1/me" ? { cookie: "cs_session=abc" } : {},
          }),
        ),
      );
      for (const c of held) c.release();
      expect(live?.statusCode).toBe(200);
      expect(ready?.statusCode).toBe(503);
      expect(busy?.statusCode, busy?.body).toBe(503);
      expect(busy?.headers["retry-after"]).toBe("5");
      const after = await small.app.inject({ method: "GET", url: "/ready" });
      expect(after.statusCode).toBe(200);
    } finally {
      await small.close();
    }
  });
});

describe("metrics", () => {
  it("export every series the alert rules read", async () => {
    await collectQueueMetrics(api.t.db);
    const server = await startMetricsServer({ host: "127.0.0.1", port: 0 });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      expect(await (await fetch(`${url}/live`)).text()).toBe("ok\n");
      expect((await fetch(`${url}/v1/me`)).status).toBe(404);
      const text = await (await fetch(`${url}/metrics`)).text();
      const exported = new Set([...text.matchAll(/^# TYPE (\S+)/gm)].map((m) => m[1]));
      const rules = readFileSync(
        fileURLToPath(new URL("../../../../infra/observability/alerts.yml", import.meta.url)),
        "utf8",
      ).replace(/^\s*#.*$/gm, "");
      const read = [...new Set(rules.match(/\b(cs|pgboss|nodejs|process)_[a-z_]+/g))];
      expect(read.length).toBeGreaterThan(5);
      for (const name of read)
        expect(exported.has(name.replace(/_(bucket|sum|count)$/, "")), name).toBe(true);
      // Every job type has a series before it has ever had a job.
      expect(text).toMatch(/pgboss_oldest_job_age_seconds\{job_type="scan.run"\} 0/);
      // Routes are templates: no ids in any label.
      expect(text).toMatch(/cs_http_requests_total\{method="GET",route="\/v1\/runs\/:id\/stream"/);
      expect(await registry.metrics()).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    } finally {
      await server.close();
    }
  });
});

// Last: it closes the server.
describe("shutdown", () => {
  it("ends open streams at once instead of waiting for them", async () => {
    const stream = await openStream(await newRun());
    const t0 = Date.now();
    await api.app.close();
    expect(Date.now() - t0).toBeLessThan(2_000);
    await expect.poll(stream.ended).toBe(true);
  });
});
