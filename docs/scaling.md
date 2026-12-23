# Scaling CodeSentra

Every service can run several replicas. No sticky sessions are needed: a run page may be served
by a different replica than the one that started the run. Why it works this way is in
[ADR 0038](decisions/0038-production-scale-and-recovery.md).

## What to add when

| Sign (metric)                                                          | Meaning                       | Do                                                                |
| ---------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------- |
| `pgboss_oldest_job_age_seconds{job_type="scan.run"}` stays above 300   | Scans arrive faster than done | Another worker-scan VM, or `WORKER_CONCURRENCY=2` on a bigger one |
| The same for `pulse.run`                                               | Too few browsers              | More worker-pulse replicas (about 1 GB of memory per 2 jobs)      |
| `cs_db_pool_connections{state="waiting"}` above 0 for minutes          | API is short of connections   | See below, before raising `DB_POOL_MAX`                           |
| p95 of `cs_http_request_duration_seconds` rises while the pool is free | API is short of CPU           | Another API replica                                               |
| Postgres CPU or I/O is saturated                                       | The shared limit              | A larger instance; lower `DATA_RETENTION_DAYS`                    |

## Database connections

Each process holds at most:
- **API**: `DB_POOL_MAX` + 5 (queue) + 1 (live progress)
- **Worker**: `DB_POOL_MAX` + 5 (queue)

The sum over all replicas must stay below Postgres's `max_connections`, with some to spare for
migrations, administration and the overlap of old and new replicas during a deploy. Example with
the default of 10: 3 API + 2 Pulse + 2 Link + 2 Scan = 3 × 16 + 6 × 15 = 138 connections, so the
common default of 100 is too low; set `DB_POOL_MAX=5` on the workers (108) or raise the limit.

Live progress uses `LISTEN`, which does not work through a transaction-mode pooler such as
PgBouncer's. Connect directly, or use session mode.

A request that gets no connection within 10 s is answered `503` with `Retry-After`.

## Workers

- `WORKER_CONCURRENCY` is the number of jobs **of each type** one process runs at once (default 1
  for Scan, 2 for Pulse and Link). Scans are CPU-bound and start containers: prefer more VMs.
- Work is shared fairly between organisations: a burst from one is spread out, and another's
  single run goes ahead of most of it.
- On `SIGTERM` a worker takes no new jobs, gives running ones 12 s, then hands them back; another
  worker starts them again. Allow **30 s** before the process is killed (`stop_grace_period`,
  `terminationGracePeriodSeconds`); Docker's default of 10 s is too short.
- A worker that dies without notice loses its jobs after about 90 s, and they are run again.

## Proxies and rate limits

Limits are counted per visitor address, so the services must know which address to believe.

| Setup                                                     | web `TRUSTED_PROXY_HOPS` | api `TRUSTED_PROXY_HOPS` | `PROXY_SECRET`             |
| --------------------------------------------------------- | ------------------------ | ------------------------ | -------------------------- |
| TLS proxy → web → API on a private network (compose)      | 1                        | 1                        | optional                   |
| CDN → load balancer → web → private API                   | 2                        | 1                        | optional                   |
| Vercel (web) → public API on Render                       | 1                        | 1                        | **required**, same on both |
| Clients connect to the API directly, with no proxy at all | —                        | 0                        | —                          |

In the third setup without the secret, all visitors share one limit and will see `429`.

## Monitoring

Set `METRICS_PORT` (for example 9464) and `METRICS_HOST=0.0.0.0` on the API and the workers, keep
the port on a private network, and point Prometheus at it with
[`prometheus.yml`](../infra/observability/prometheus.yml) and
[`alerts.yml`](../infra/observability/alerts.yml). The same port answers `/live`.

## Upgrading a large installation to this version

Migration `0014` builds 18 indexes. While each is built, writes to its table wait. At 300,000
runs that is under a second per index; with many millions of rows in `code_edges` or `findings`
run it in a quiet period, or first create the same indexes by hand with
`CREATE INDEX CONCURRENTLY` under other names and drop those afterwards.
