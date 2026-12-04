# JPS — HA, API Gateway & DR readiness plan (v2)

**Based on:** Application Team Guideline v3 and Infra Team Guideline v1.1 (both 27 Nov 2026), checked against the JPS code on `staging` (30 Nov 2026). Replaces the first version of this plan.

**Status (1 Dec):** Phase 1 is on staging (PR #50) and in `pre-production` (PR #51, not yet deployed to production). Guideline v4 work (§0b) is coded on branch `feat/ha-v4-readiness`, tested locally, not deployed. The Zone B pilot waits for infra to clean the Zone B backend.

> **Update 4 Dec:** Zone B was rebuilt as new servers (frontend 172.28.96.50, backend 172.28.96.51, 8 GiB each) and the ALB addresses changed (see HA-GOLIVE-CHECKLIST.md). References below to 172.31.96.x describe the old clones.

## 0. Reassessment against Guideline v4 (1 Dec) — supersedes sections 1 to 4 where they differ

v4 (Application Team Guideline, 1 Dec) changes the routing and adds a mandatory **isolated Zone B pilot** before production is touched.

| v4 rule | JPS status |
|---|---|
| ALB → **frontend only**; the FE nginx forwards `/api` (and for JPS `/auth`, `/jetty-live-*`) to **both** backends by name | The `/auth` and Jetty Live path problem in section 2 **no longer exists**. Done: `Frontend/nginx.ha.conf.template` + `docker/15-jps-ha-nginx.sh` (`BACKEND_SERVERS`, failover to the next node, `/health`) |
| R7 DB TLS: set SSL mode **and** CA file explicitly | Done: `DATABASE_SSL=require\|verify-full`, `DATABASE_SSL_CA` (`lib/db-config.js`). `sslmode` in the URL is stripped, because node-pg treats `require` as a full certificate check |
| Pool size from env | Done: `PG_POOL_MAX` |
| `/health/ready` fails when the file mount is missing | Done: `UPLOAD_MOUNT_REQUIRED=true` + optional `UPLOAD_MOUNT_MARKER` (off by default) |
| Warn or refuse on default secrets | Done: `JWT_SECRET` / `SSO_TOKEN_SECRET` checked at start-up; `REQUIRE_STRONG_SECRETS=true` makes it fatal |
| Pin each compose network to a /24 outside 172.16.0.0/12 | Done in `deploy/ha/*.yml` (`JPS_SUBNET`, proposed `192.168.251.0/24`, free on the Zone B backend) |
| Migrations as a one-off step before the containers | Done: `jps-migrate` compose profile; `release.sh` runs it once, then replaces the API containers one at a time |
| Production image, no build on servers | `Backend/Dockerfile.prod` (locked deps, health check, no live reload). Registry push still waits for infra (D5) |
| Zone B servers must start empty; never copy settings between zones | **Not met today.** The Zone B backend (172.31.96.51) is a clone running about 28 production containers and cron jobs. JPS's container and cron lines were stopped on 1 Dec. Infra must clean the rest before the pilot |
| Isolated pilot: own DB on the staging RDS, Mailpit, SSO off, own files, unused ports, pinned subnet | Kit in `deploy/zone-b-pilot/` (README, `pilot.env.example`, `preflight.sh`, `copy-db.sh`, `release.sh`, `ha-check.sh`, two pilot compose files) |
| D2: files stay on the Synology on every backend node | Route from Zone B is missing (infra). The pilot uses a local volume with the mount check off |
| D4: one-replica workers | `jps-worker` and `jps-jetty-live` stay single-copy (profiles in the compose files) |

**Tested locally (Docker, node 20):** two production-image backends + the new nginx on a pinned `192.168.251.0/24` network. The file-store check returns 503 until the marker exists, then 200. 150 of 150 requests succeeded while one backend was stopped mid-run, and 40 of 40 with the other node stopped. Stopped containers exit 0 (graceful shutdown). Not yet run on Zone B.

**Findings on the Zone B backend (1 Dec):** Docker networks `172.16.247.0/24`, `172.16.249.0/24` and `172.16.250.0/24` overlap plant ranges (the ATG sources `.15`/`.16`/`.17` have /32 host routes, `172.16.11.77` has none). `172.31.0.0/16` (`dhm_default`) overlaps the Zone B vSwitch. Memory is 3.4 GiB with 150 MiB free.

## 1. What the guidelines require, and where JPS stands

| Rule | What it asks | JPS today | Work |
|---|---|---|---|
| R3 `/api` path | One `/api` path behind the ALB; partner APIs also on the API Gateway | Browser API is `/api/v1`. **But** SSO is at `/auth/hub` and `/auth/oidc/*`, and Jetty Live at `/jetty-live-stream/*` and `/jetty-live-ws` — all outside `/api`. The ALB sends everything that is not `/api/*` to the frontend | Config + decision (§4, Q1) |
| R4 no local state | No session, cache or file in the process or on local disk | Auth = JWT cookie, OIDC state = signed cookie, uploads use `UPLOAD_DIR` (NAS-ready). Token cache and OIDC discovery cache are only caches. **Rate limiters are in memory** | Small |
| R5 jobs once | Lock, or a single-replica worker | 5 cron jobs already hold a Postgres lock. **Email worker, webhook worker, ATG job startup and log purge do not** | **Code (main blocker)** |
| R6 Redis | Move Redis containers to ApsaraDB Redis | JPS uses no Redis | None |
| R7 PG HA | `sslmode=require`, reconnect after failover, migrations once | No SSL setting anywhere. Pool has keepalive and timeouts. Migrations are a one-off `exec` | Config (see trap below) |
| R8 DNS names | No fixed IPs (Zone B is 172.28.96.x since the 4 Dec rebuild) | Hard-coded IPs in `datahub-config.js`, `nginx.alicloud-app.conf`, backup scripts, `.env.example` | Config + 1 code line |
| R9 DR start | Starts from image + env only | Dockerfile is a dev one (`npm install`, `node --watch`); images built on servers | New production image |
| R10 staging | Same images and env names | Staging runs on its own compose files | Align |

**Singletons (infra D4):** Jetty Live (RTSP relay) and the new `jps-worker` run on Zone A only, with a stopped cold standby on Zone B.

## 2. Review: what the documents get right, overstate, or miss

**Right**
- Email and webhook workers have no row claiming. With two nodes both send every item. This is the real blocker.
- No Redis needed. Jetty Live stays one copy, behind the ALB with WebSocket, not on the API Gateway.

**Overstated**
- "Move the cron jobs into a single-replica worker." The 5 jobs (tank gauging poll, daily cargo aggregate, ATG purge, SLA notifications, admin-ops alerts) already take `pg_try_advisory_lock`, so two nodes cannot double-run them. The actual problem: cron is on one host and calls `docker compose exec jps-api`, which breaks once `container_name` is removed. Moving the schedule into a worker is for tidiness, not safety.
- Effort "M-L". The code part is about one week; the rest is packaging and config.

**Missed (found in the code)**
1. **ATG gap jobs.** On startup `failInterruptedJobs()` marks every `running` job as failed. Restarting node B kills a resync running on node A.
2. **`sslmode=require` fails on our pg driver.** The installed `pg` treats `require` as `verify-full`, so the connection is rejected unless the ApsaraDB CA is trusted. Use `?uselibpqcompat=true&sslmode=require`, or ship the CA and use `verify-full`. Test on staging first.
3. **Keep-alive mismatch.** The ALB idle timeout will be ≥ 120 s; Node's default keep-alive is 5 s. The ALB reuses a connection Node just closed → random 502s. Set the server keep-alive above the ALB idle timeout.
4. **Health check design.** ALB checks `/health/ready` every 5 s and drops a node after 3 failures. A DB blip would then drop both nodes at once. Ready = short-timeout DB check; live = process only.
5. **Two proxy chains.** Browser: Cloudflare → WAF → ALB. Partner: Cloudflare → WAF → API Gateway. A fixed hop count in `TRUST_PROXY` cannot match both. Set it to the CIDR ranges of the ALB and gateway (config only; Express accepts a CIDR list).
6. **In-memory rate limits** (login, partner API) double with two nodes and reset on restart. The guideline puts throttling on the gateway for partners. Login limit stays per node (halve it via env).
7. **Long browser calls** (OCR, Excel export, ATG resync) now hit the ALB timeout, not the gateway.
8. **Plant-network addresses inside the VPC range.** The ATG tank gauging servers (172.16.11.77, 172.16.246.10) and the Jetty Live camera (172.16.247.222) sit inside the new VPC range 172.16.0.0/12. They need working routes from Zone A **and** Zone B (if a singleton fails over there). Confirm with infra (Q6).
9. **Egress IP.** ATG, AIS and partners may whitelist today's 147.139.176.70. Infra plans a NAT Gateway with a fixed address; we must list who whitelists it (Q7).

## 3. Plan

### Phase 1 — code (JPS-owned, no platform decision needed; start now)

| # | Change | Files |
|---|---|---|
| 1.1 | Email queue: claim rows with `FOR UPDATE SKIP LOCKED`, status `sending` + `claimed_at`; requeue stale claims | `notification-email-worker.js`, migration |
| 1.2 | Webhook queue: same claim pattern | `integration-webhooks.js`, migration |
| 1.3 | ATG gap jobs: record `instance_id` and heartbeat; startup fails only own or stale jobs | `atg-gap-jobs.js`, `index.js`, migration |
| 1.4 | Advisory lock on the daily integration-log purge | `integration-log-retention.js` |
| 1.5 | `/health/live` (process) and `/health/ready` (DB, short timeout) | `index.js`, new `lib/lifecycle.js` |
| 1.6 | Graceful shutdown on SIGTERM (stop timers, drain within 30 s, close pool); server keep-alive and header timeouts from env | `index.js`, `lib/lifecycle.js` |
| 1.7 | `JPS_ROLE=api\|worker\|all` (default `all` = today's behaviour). `worker` runs the background loops and the 5 scheduled jobs in-process; `api` runs none | new `src/worker.js`, `index.js` |
| 1.8 | Remove the hard-coded `172.28.92.57` default from the DataHub webhook URL; require env | `datahub-config.js` |
| 1.9 | Tests: claim once under two parallel callers, stale requeue, job ownership, role switch, ready/live | `*.test.js` |

Pool budget for the DB team: default pool max 10 → 2 API nodes + 1 worker = up to 30 connections.

**Phase 1 result (done, local tests pass):**

| # | What was built |
|---|---|
| 1.1 / 1.2 | Email and webhook queues are claimed with `FOR UPDATE SKIP LOCKED` plus a lease (`claimed_at` for email, `next_attempt_at` for webhooks). A crashed node's claim expires after 10 min (env, min 1 min). Delivery is at-least-once |
| 1.3 | ATG gap jobs record `owner_instance` and a 30 s heartbeat. Startup fails only jobs with no heartbeat for 90 s; shutdown fails the node's own jobs |
| 1.4 | Daily integration-log purge holds a database lock |
| 1.5 | `/health/live` (process only) and `/health/ready` (database, 2 s timeout, 503 while draining), at `/health/*` and `/api/v1/health/*` |
| 1.6 | SIGTERM: stop loops, close the server, wait for in-flight work, fail own ATG jobs, close the pool, exit (25 s cap). Keep-alive 125 s |
| 1.7 | `JPS_ROLE=all\|api\|worker` (default `all` = unchanged). `worker` runs the loops and 6 scheduled jobs in-process (tank poll and admin-ops alerts every 15 min, SLA d1 every 30 min, cargo aggregate hourly, SLA breach 01:00, ATG purge 02:20 in `JPS_SCHEDULER_TZ`, default Asia/Jakarta) |
| 1.8 | Hard-coded DataHub callback IP removed (display only; empty until `JPS_DATAHUB_WEBHOOK_CALLBACK_URL` is set) |
| 1.9 | 14 new tests (two-node claims against the real database, job ownership, lock behaviour, health, scheduler timing); migration `160_multi_node_claims.sql` |

**Found while building (not in the guidelines):**
1. **Existing job locks were unreliable.** The five jobs took their lock through the connection pool, so the lock and the unlock could run on different connections. It worked only because each cron run was a short process. In a long-running worker it would leak. All five now hold the lock on one dedicated connection (`lib/advisory-lock.js`).
2. **Two lock-key collisions.** Admin-ops alerts and the tank gauging poll both used key 930932, so when both fire at the same minute (`*/15`) one is skipped. The ATG sample purge and the AIS poller both used 930933. Keys are now unique (admin-ops 930935, purge 930936); a test guards uniqueness. Worth checking whether the tank poll was being skipped in production.
3. `src/lib/ais-poll-job.js` is untracked work in progress, so I left it on its own lock code (key 930933, no collision any more).

**Before using `JPS_ROLE=worker` in production:** stop the matching host cron lines for the same jobs (the locks prevent overlap, not double scheduling), and confirm the host crontab time zone equals `JPS_SCHEDULER_TZ` (the 01:00 and 02:20 jobs depend on it).

### Phase 2 — packaging and config (JPS repo; after infra decides D2, D3, D4, D5)

- **Production image:** `npm ci --omit=dev`, `CMD node src/index.js`, no source mount; pushed to ACR by CI (no builds on servers).
- **Compose per environment** (prod-A, prod-B, staging, DR): no `container_name`; ports bound to the private IP or 127.0.0.1; services `jps-api`, `jps-worker` (Zone A only), `jps-jetty-live` (Zone A only), one-off `jps-migrate`.
- **Deploy and backup scripts:** pull images instead of building; stop using `exec jps-api`; backup target moves from the Synology path to NAS or RDS backup.
- **Database URL** by DNS name with the SSL fix from §2.2.
- **Files:** `UPLOAD_DIR` → `/mnt/nas/jps` on every node.
- **Frontend nginx (v4, supersedes the earlier plan):** the ALB goes to the frontend only. Keep the FE proxy for `/api`, `/auth/*` and `/jetty-live-*`, pointed at both backends and the Zone A relay by DNS name. Done: `Frontend/nginx.ha.conf.template`.
- **Proxy trust:** `TRUST_PROXY` = ALB and API Gateway CIDRs. `CORS_ORIGIN`, `JPS_PUBLIC_ORIGIN`, `OIDC_REDIRECT_URI` from env per environment.
- **Partner API on the API Gateway:** keep `x-api-key` for partners that cannot do OAuth; allow the integration API and DataHub webhook (raw body kept for the signature) from the gateway only; update `JPS_DATAHUB_WEBHOOK_CALLBACK_URL`; tell partners before cutover.
- **Jetty Live on the ALB** with WebSocket and long idle timeout; its nginx upstream points to the Zone A DNS name (Zone B has it stopped).

### Phase 3 — prove it on staging (the 4 HA tests the cutover runbook requires)

1. **Node kill:** two API nodes; kill one under load → no errors beyond in-flight requests.
2. **Jobs run once:** queue 200 emails and webhooks → each sent once; restart one node during an ATG resync → job survives.
3. **File round-trip:** upload a document through node A, download through node B (NAS).
4. **Rolling deploy:** redeploy one node at a time with 30 s draining → no failed requests.
5. Extra: ApsaraDB failover drill (reconnect within 60 s, record whether a restart is needed); check `max_connections` against the pool budget; SSL connection to ApsaraDB.

### Phase 4 — cutover and DR (infra-led; JPS is in Wave 4, after Hub and the other apps)

- Per the cutover runbook: T-7 tests pass, T-1 DNS TTL 60 s and snapshots, T0 deploy on both zones with Zone B weight 0, then 10 → 50 → 100 % over a working day, 7 days on the old path, rollback = weight 0 or old DNS. Migrations must stay backward-compatible.
- JPS is Tier 1 (DR RTO target < 2 h): DR starts the same ACR images with the DR env and DTS replica; Redis is not used so nothing is lost there; uploads need NAS replication to Zone C; SMTP relay for DR still undecided.

## 4. Questions and decisions (updated 1 Dec, after Guideline v4)

| # | Topic | Status | Owner |
|---|---|---|---|
| 1 | SSO and Jetty Live paths | **Closed.** v4: ALB to frontend only; the FE nginx forwards `/auth` and Jetty Live. Coded | — |
| 2 | Uploads (Synology) | **Open.** v4 D2: files stay on the Synology, mounted on every backend; the Zone B route is missing. The Synology is **not replicated**, so DR (Zone C) has no uploaded files unless it is copied (v4 D6) | Network / Infra |
| 3 | Internal DNS names | **Open.** v4 D3. JPS needs `jps-be-a`, `jps-be-b` and `jps-live` (proposed names under `.int.energi-up.com`) | Infra |
| 4 | Worker and Jetty Live placement | **Decided (JPS owner):** Zone A only, standby stopped in Zone B. Zone B visitors still see CCTV: the Zone B frontend forwards to the Zone A relay by name (needs a path to ports 3081 and 9999). If Zone A is down, CCTV stops until the standby is started. Improvement to test: if the camera allows two streams, run the relay in both zones with failover | JPS owner / Infra |
| 5 | Timeouts and body size | **Open.** API Gateway is not built (v4 D11), so nothing to configure; partners keep today's path. JPS needs ALB idle timeout of at least 120 s and a 25 MB body limit (infra guideline: idle at least 120 s, body "agreed per app") | Infra |
| 6 | Routes to ATG (172.16.11.77, 172.16.246.10) and camera (172.16.247.222) | **Not yet.** Low priority while D4 is Zone A only (Zone B needs them only for a manual failover). Zone B Docker network `172.16.247.0/24` (aastar-price) hides the camera subnet there | Network |
| 7 | IP allow-lists | **Likely none for JPS.** Deployed code calls only internal systems (ATG, DataHub, Hub, SMTP, KLIP); the AIS clients are unreleased. Ask the ATG, KLIP and SMTP owners whether they allow only 172.28.80.x and add 172.31.96.x for a Zone B failover | JPS owner |
| 8 | Public ALB / exposure | **Open.** v4 D8: pilots use the internal ALB; JPS is the public `energi-up.com`, so production cutover waits on infra. Hub is private; JPS keeps its own login | Infra |
| 9 | SMTP relay | **To verify.** Expected yes. Test from Zone B: `timeout 5 bash -c '</dev/tcp/mail.energi-up.com/587' && echo OPEN \|\| echo BLOCKED`; later from Zone C | JPS owner / Infra |

**Owner answers (1 Dec):** the Synology is out of scope for now (deferred, still a gate before real traffic reaches Zone B); internal DNS names later; ALB idle timeout, body limit and the public ALB are available; routes to ATG and camera requested and not a blocker. Deploying is not going live: every open item is tracked in [HA-GOLIVE-CHECKLIST.md](HA-GOLIVE-CHECKLIST.md).

**Waiting on infra:** the Zone B backend (172.31.96.51) is a clone running about 28 production containers and cron jobs. Infra must remove everything copied from Zone A (except the PM pilot containers), rotate copied secrets, and hand over a clean server. JPS's own container and cron lines on it are already stopped.
