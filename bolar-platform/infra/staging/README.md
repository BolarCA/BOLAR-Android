# Staging deployment

Single deployment target: a container host (any Docker-capable VM or ECS task set) running
`docker-compose.staging.yml` with managed PostgreSQL 16 (RDS/Cloud SQL/Neon) and S3-compatible storage.

## Host prerequisites
- Docker Engine + compose plugin (v2.20 or newer for `up --wait`); `ghcr.io` pull access for the deploy user.
- `/etc/bolar/staging.env` with: `DATABASE_URL`, `AUTH_JWT_SECRET` (>= 32 chars, from the secret manager),
  `REDIS_URL=redis://redis:6379`, `STORAGE_DRIVER=s3`, `STORAGE_BUCKET`, `STORAGE_REGION`, `STORAGE_ACCESS_KEY`,
  `STORAGE_SECRET_KEY`, `EMAIL_DRIVER=sendgrid`, `SENDGRID_MODE=sandbox`, `SENDGRID_API_KEY`, `STRIPE_MODE=sandbox`
  (test keys only) with `STRIPE_WEBHOOK_SECRET`, `DOCUSIGN_MODE=sandbox` with `DOCUSIGN_HMAC_KEY`, `SENTRY_DSN`,
  `WEB_BASE_URL`, `API_BASE_URL`, `CORS_ORIGINS`. Providers left in `mock` mode refuse to start in production unless
  their webhook secret (`STRIPE_WEBHOOK_SECRET`, `DOCUSIGN_WEBHOOK_SECRET`) is set, because the built-in mock secrets
  are public.
- Daily PostgreSQL snapshot (managed) plus weekly `pg_dump` to the storage bucket (docs/runbooks/backup-restore.md).

## TLS and network exposure (required)
The compose file binds `api` (4000) and `web` (3000) to `127.0.0.1` only. Nothing in the stack terminates TLS, and the
API carries bearer tokens and personal data, so the host must run a TLS-terminating reverse proxy and that proxy is the
only process allowed to listen on a routable interface:

- Caddy (automatic certificates), `/etc/caddy/Caddyfile`:
  ```
  app.staging.example.com {
    reverse_proxy 127.0.0.1:3000
  }
  api.staging.example.com {
    reverse_proxy 127.0.0.1:4000
    header -Server
  }
  ```
- or nginx with certbot: `proxy_pass http://127.0.0.1:4000;` plus `proxy_set_header X-Forwarded-For $remote_addr;`
  and `X-Forwarded-Proto https`.

Set `API_BASE_URL`/`WEB_BASE_URL`/`CORS_ORIGINS` to the proxied https hostnames and `NEXT_PUBLIC_API_BASE_URL` (web image
build arg, `vars.STAGING_API_BASE_URL`) to the API's https URL. The host firewall allows 80/443 to the proxy only;
4000/3000 are never opened. The deploy workflow's own health probe runs on the host against `127.0.0.1:4000`.

## Readiness
Every long-running service declares a `healthcheck`; `api` and `workers` start only after Redis is healthy and `web`
after the API is. The workflow runs `docker compose up -d --wait --wait-timeout 180`, which fails the deploy (and
triggers the rollback step) when any service does not become healthy, instead of smoke-testing a half-started stack.

## Deploy flow (automated by `.github/workflows/deploy-staging.yml`)
1. CI must be green on the commit that is checked out (`inputs.ref` resolved to a SHA).
2. Build and push `bolar-api`, `bolar-workers`, `bolar-web` images tagged with that SHA.
3. SSH to the host: `IMAGE_TAG=<sha> docker compose --profile migrate run --rm migrate` (forward-only migrations).
4. `IMAGE_TAG=<sha> docker compose up -d --wait api workers web`.
5. Smoke: `GET /health` returns `ok` through the proxy; Playwright smoke against the staging URL; check Sentry has no new
   issues.
6. Record the previous tag in `/etc/bolar/previous_tag` for rollback.

## Rollback
`IMAGE_TAG=$(cat /etc/bolar/previous_tag) docker compose up -d --wait api workers web`. Migrations are additive; a schema
rollback requires the down-migration noted in the PR (docs/runbooks/deploy-rollback.md).
