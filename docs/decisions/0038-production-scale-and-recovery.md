# 0038 — Scaling out, and recovering from deploys, crashes and blips

- **Status:** accepted

## Context

The services were stateless and the queue handed each job to one worker, so replicas could be
added. Measuring a database of 300,000 runs, and stopping processes in the middle of work,
showed what would fail first:

| Found                                                                                                     | Measured before                                          | After                                       |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------- |
| Starting or finishing a run scanned the whole `runs` table (Link children, user and host limits, sweep)   | ~14 ms each, growing with the table                      | < 0.1 ms, index lookups                     |
| Retention was one `DELETE` under a 30 s statement timeout                                                 | 26 s for 110,000 runs; a larger backlog rolls back       | 100,000 runs in 8 s, committed in batches   |
| A deploy during a job waited for it until the process was killed; the job stayed locked until its timeout | up to 15 min for a Scan                                  | handed back within 14 s                     |
| A crashed worker's job waited for the same timeout                                                        | up to 15 min                                             | about 1.5 min (missed heartbeats)           |
| A run committed but not enqueued (a crash in between) was never started                                   | `queued` forever                                         | enqueued by the next sweep after 2 min      |
| A run page open during a database blip missed the end of the run                                          | stuck until reloaded                                     | re-reads on reconnect                       |
| One open run page blocked the API's shutdown                                                              | killed after 25 s, nothing drained                       | streams end at once, the browser reconnects |
| Rotating `X-Forwarded-For` escaped every per-address limit                                                | 40 of 40 sign-in guesses let through, with a limit of 30 | limited                                     |
| One org's burst delayed every other org                                                                   | 13th of 13                                               | at most one job ahead of it                 |
| The alert rules read metrics nothing exported                                                             | no alert could fire                                      | exported, and a test compares the two       |

## Decisions

1. **An attempt may only write a run while it owns the job.** When a worker hands a job back, or
   the queue took it away after missed heartbeats, the attempt's steps throw `JobLost`. Without
   this, an aborted step was recorded as a failed step and the run finished as failed while
   another worker was running it. A job _timeout_ is unchanged: it still ends the run.
2. **The queue is reconciled with the runs, instead of a transactional outbox.** Job id = run id
   makes enqueueing idempotent, so a sweep can enqueue any unfinished run that has no job. An
   outbox would add a table and a relay for the same guarantee. A run older than 24 hours is
   failed with the reason instead, because starting it unannounced would surprise its owner.
3. **Fair queueing by turn.** A job's priority is minus the time its turn comes: now, plus the
   expected duration of the org's jobs that already wait. Because turns are points in time,
   waiting jobs overtake newer ones and nothing starves. A cap on concurrent jobs per org would
   have left workers idle, and does nothing with a single Scan worker.
4. **Liveness checks no dependency.** Orchestrators restart what fails liveness. `/health`
   checked the database, so a database outage restarted every replica. `/live` only proves that
   the process answers; `/ready` decides rotation; `/health` stays for people and monitors.
5. **Client addresses are believed only from known proxies.** `TRUSTED_PROXY_HOPS` says how many
   `X-Forwarded-For` entries the proxies wrote. Where the API is public and the web app reaches
   it over the internet (Render + Vercel), the web app proves itself with `PROXY_SECRET`.
6. **Metrics are pulled from a private port** (`METRICS_PORT`), never from the public API. Labels
   are route templates, job types and fixed words: no ids, URLs or tenants.

## Consequences and limits

- A job handed back uses one of its three retries. A run interrupted by four deploys in a row
  fails, and says why.
- A handler that ignores its abort signal keeps running until its process exits; its database
  writes outside the step API can still land. Both kinds of run replace their results in one
  transaction, so the next attempt overwrites them.
- Per-address request limits are counted in each API replica's memory, so N replicas allow up to
  N times the limit. The limits that cost money or email (runs per org, user and host; sign-in
  links per address) are counted in Postgres and hold across replicas.
- The migration builds indexes in a transaction, which blocks writes to those tables while it
  runs: under a second per index at 300,000 runs. See the upgrade note in `docs/scaling.md`.
- Queue, API and data share one Postgres. That is the next limit; `docs/scaling.md` says how to
  see it coming.
