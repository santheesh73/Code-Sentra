# Deployment (self-hosted)

This is the deployment-ready path for running CodeSentra on **your own hosts** with Docker
Compose and pushed images. For the managed path (Render + Vercel) see
[`runbook.md`](runbook.md); the GitHub App is covered in
[`github-app-setup.md`](github-app-setup.md). Nothing here deploys anything — it documents the
commands and configs an operator runs by hand.

## Topology

| Tier | Runs                                                    | Config                                                                            |
| ---- | ------------------------------------------------------- | --------------------------------------------------------------------------------- |
| App  | API, worker-pulse, worker-link, web, migrate (one-shot) | [`infra/deploy/app.compose.yml`](../infra/deploy/app.compose.yml)                 |
| Scan | worker-scan on a dedicated gVisor VM                    | [`infra/deploy/worker-scan.compose.yml`](../infra/deploy/worker-scan.compose.yml) |
| Data | Postgres 16, S3-compatible object storage               | managed services you provide                                                      |

Why worker-scan is separate: it runs untrusted project code, so it only ever runs inside the
sandbox on an isolated VM with the gVisor (`runsc`) runtime. Nothing else runs on that VM.
The app tier is stateless and horizontally scalable (the queue hands each job to one replica
— see `packages/queue`), so you can run several copies of each worker.

## Images

Build and push the five images to your registry (`$REG`, `$TAG`):

```sh
docker build -f infra/node/Dockerfile --build-arg SERVICE=api         -t $REG/codesentra-api:$TAG .
docker build -f infra/node/Dockerfile --build-arg SERVICE=worker-link -t $REG/codesentra-worker-link:$TAG .
docker build -f infra/pulse/Dockerfile                                 -t $REG/codesentra-worker-pulse:$TAG .
docker build -f infra/scan/Dockerfile                                  -t $REG/codesentra-worker-scan:$TAG .
docker build -t $REG/codesentra-sandbox:$TAG infra/sandbox
docker build -f infra/web/Dockerfile                                   -t $REG/codesentra-web:$TAG .
docker push $REG/codesentra-{api,worker-link,worker-pulse,worker-scan,sandbox,web}:$TAG
```

CI builds, smoke-tests and Trivy-scans the service images on every push (`images` job). The
images run as a non-root user and carry only the deployed service's production dependencies.

## Configuration

Render [`.env.production.example`](../.env.production.example) through your secret manager into
an env file (e.g. `/etc/codesentra/app.env`). Each service receives **only** the variables it
needs (`packages/config` `SERVICE_ENV`): the API and Pulse worker never see the Anthropic key;
the scan worker never sees Slack. Every integration a service declares is required in
production — a missing or placeholder value makes it refuse to start.

Generate the secrets once:
- `ENCRYPTION_KEY` — 32 bytes base64 (`openssl rand -base64 32`). Rotating it later: set the
  new key and move the old to `ENCRYPTION_KEY_PREVIOUS` (ADR 0025).
- `SESSION_SECRET` — ≥ 32 random chars.
- GitHub App secrets — via [`github-app-setup.md`](github-app-setup.md); validate with
  `node scripts/github-app/setup.mjs verify --env-file /etc/codesentra/app.env`.

Point `DATABASE_URL` at the role that **owns the database** and runs the migrations. The services
switch to the restricted `codesentra_app` role by themselves inside every tenant transaction, so
row-level security applies there; never connect as `codesentra_app`, which cannot log in and sees
nothing outside a tenant. If the owner cannot `CREATE ROLE`, an administrator creates it once:

```sql
CREATE ROLE codesentra_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT codesentra_app TO <owner> WITH ADMIN OPTION;
```

## Bring up the app tier

```sh
cd infra/deploy
E=/etc/codesentra/app.env

# 1. Migrate (idempotent; exits 0 when the schema is current).
docker compose --env-file $E -f app.compose.yml run --rm migrate

# 2. Start API, workers and web.
docker compose --env-file $E -f app.compose.yml up -d

# 3. Health.
curl -fsS https://<api-host>/health     # {"status":"ok","checks":{"database":"ok","queue":"ok"}}
docker compose --env-file $E -f app.compose.yml ps   # api + web show healthy
```

The compose publishes the API and web to `127.0.0.1` by default (`API_PUBLISH`, `WEB_PUBLISH`);
put your own TLS-terminating reverse proxy in front. The GitHub webhook must reach the **API**
directly (`https://<api-host>/v1/webhooks/github`), not the web proxy, because push payloads
can exceed a typical proxy body limit.

Object storage needs CORS for direct browser uploads (ADR 0024): allow `POST` from
`PUBLIC_APP_URL`.

## Bring up the scan VM

On a separate VM with Docker + gVisor installed (https://gvisor.dev/docs/user_guide/install/):

```sh
# /etc/codesentra/worker-scan.env: DATABASE_URL, ENCRYPTION_KEY, S3_*, GITHUB_APP_*,
# ANTHROPIC_*, WORKER_SCAN_IMAGE, SANDBOX_IMAGE, DOCKER_GID=$(stat -c %g /var/run/docker.sock)
docker compose --env-file /etc/codesentra/worker-scan.env -f worker-scan.compose.yml up -d
```

See [`runbook.md`](runbook.md) §5 and [`../infra/sandbox/RUNTIME.md`](../infra/sandbox/RUNTIME.md)
for the runtime requirements (the worker refuses `runc` in production).

## Deploying a new version

1. Build and push the images at the new `$TAG`; update the `*_IMAGE` values in the env file.
2. `run --rm migrate` (migrations are backward-compatible; apply before the new code).
3. `up -d` to roll the app tier; update the scan VM separately.
4. Re-check `/health` and watch the worker logs for `worker-link ready` / `worker-pulse ready`.

To roll back, point the `*_IMAGE` tags at the previous build and `up -d` again; migrations are
additive, so the older code runs against the newer schema.

## Backups and migration safety

**Migrations** are forward-only and idempotent (`node node_modules/@codesentra/db/dist/migrate-cli.js`,
run as the pre-deploy step above). A CI gate (`packages/db` `migration-safety.test.ts`) proves
on every change that they apply cleanly to an empty Postgres 16, re-run as a no-op, leave RLS
enabled on the tenant tables, and introduce no unreviewed data-losing DDL (a deliberate one
must carry a `-- migration-safety: allow-destructive <reason>` marker).

**Database backups** use [`scripts/backup-restore.sh`](../scripts/backup-restore.sh) (Postgres
custom-format archives):

```sh
# Nightly backup (cron): a timestamped archive to durable storage.
scripts/backup-restore.sh backup "$DATABASE_URL" "backup-$(date +%F).dump"

# Restore into an EMPTY database.
scripts/backup-restore.sh restore "$TARGET_URL" backup-2026-01-01.dump

# Rehearse restore: dump the source, restore into a throwaway DB on an admin connection,
# and verify the table/row-count fingerprints match. Run this regularly — a backup you have
# never restored is not a backup.
scripts/backup-restore.sh rehearse "$DATABASE_URL" "$ADMIN_URL"
```

**Object storage** (uploaded zips, snapshots) is backed up by your bucket's own versioning or
cross-region replication, not this script; enable it when you provision the bucket.

## Data lifecycle: retention, deletion and export

- **Retention** — set `DATA_RETENTION_DAYS` to prune terminal, unreferenced runs (and their
  evidence/findings, which cascade) older than the window; worker-link sweeps every few hours.
  Runs referenced by an issue or that have child runs are kept. 0 keeps everything. Object
  artifacts expire via the bucket lifecycle policy above.
- **Deletion** — an org owner deletes the whole organization at `DELETE /v1/orgs/:id` (confirm
  with its slug): every tenant row cascades and its stored snapshots/screenshots are purged.
- **Export** — an org owner downloads a portable JSON export at `GET /v1/orgs/:id/export`
  (org, projects, environments, issues and bounded recent run summaries; no raw evidence
  payloads or secrets).

## Verify end to end

Run a full check on a test project (upload a zip, add a deploy URL). The run view should show
Scan, Pulse, then Link, with no unexpected gaps. Open a PR on an installed repository and
confirm the CodeSentra check run appears.
