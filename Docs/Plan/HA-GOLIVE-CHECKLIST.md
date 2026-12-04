# JPS HA go-live checklist (two zones)

Deploying code is not going live. Each item below must be closed with the network and infra teams before real users are routed to Zone B. Scope: **JPS only** (PID is handled separately; other apps are other teams' work).

Status as of 1 Dec 2026. Plan and background: [HA-APIGW-READINESS-PLAN.md](HA-APIGW-READINESS-PLAN.md).

## New Zone B servers and ALB addresses (4 Dec 2026)

| Server | Address | Size |
|---|---|---|
| ZoneB-ECS-App (frontend) | 172.28.96.50 | ecs.g9i.large, 2 vCPU, 8 GiB, 80 GB |
| ZoneB-ECS-DB (backend) | 172.28.96.51 | ecs.g9i.large, 2 vCPU, 8 GiB, 80 GB |

| ALB | Zone A | Zone B |
|---|---|---|
| Local (office) | 172.28.92.68 | 172.28.103.207 |
| Internet | 172.28.92.71 | 172.28.103.210 |

These replace the earlier clones at 172.31.96.50 and .51 (history below refers to those). The new servers must be audited for leftovers before use.

## Team decisions (3 Dec 2026)

- Make changes in **Zone B only**. Zone A, the production environment and the Zone B database are not touched. Phase 1 on production Zone A (deployed 1 Dec) stays as it is; the v4 code is not redeployed to Zone A.
- All HA work lives on branch **`HA`** (created from `pre-production`, `d35de08`). The API Gateway is not ready yet, so nothing is configured for it.
- Zone B uses a **new test domain**, registered with a hosts-file line on the testers' PCs.
- The Zone B pilot uses the existing **staging database** (`jps_db`), not production data; no database copy and no migration is run by us.

## Done

| Item | Detail |
|---|---|
| Phase 1 in production (Zone A) | Claim queues, job locks, health checks, graceful stop, `JPS_ROLE`. Deployed 1 Dec (`634c971`), verified. Migration 160 applied |
| Guideline v4 code | DB TLS and pool size from env, file-store ready check, secret check, production image, two-backend nginx, compose files, pilot kit. On `staging` (PR #52); not deployed anywhere |
| ALB idle timeout (at least 120 s) and body limit (25 MB) | Available, per the JPS owner. Confirm the numbers at go-live |
| Public ALB for `energi-up.com` | Available, per the JPS owner. Confirm the listener and host rule at go-live |
| JPS container and cron on the cloned Zone B backend | Stopped and disabled on 1 Dec (cron backup in `/root/crontab.backup-20261201`) |

## Open: must close before real users reach Zone B

| # | Item | Why it gates go-live | Owner | Status |
|---|---|---|---|---|
| 1 | Zone B backend and frontend are clean (no copied production containers, cron or secrets) | Duplicate jobs and emails for every app; the pilot cannot run | Infra | Waiting. Message to infra to be confirmed sent |
| 2 | Shared uploads: every backend node sees the same files | A document uploaded through one node is invisible on the other. Turn on `UPLOAD_MOUNT_REQUIRED` and the marker file when the share exists | Network / Infra | **Deferred by the JPS owner.** The pilot uses a local volume. Must be solved before Zone B serves real traffic |
| 3 | Internal DNS names `jps-be-a`, `jps-be-b`, `jps-live` | The frontend forwards to both backends and to the CCTV relay by name; pilot may use IPs | Infra | Later (requested when closer to go-live) |
| 4 | Zone B frontend can reach the Zone A CCTV relay (ports 3081, 9999) | Visitors routed to Zone B must still see live CCTV | Network | To verify |
| 5 | Zone B reaches the SMTP relay (`mail.energi-up.com:587`); Zone C later | Notification emails | Infra | To verify (one-line test in the plan) |
| 6 | ATG (`172.16.11.77`, `172.16.246.10`) and camera (`172.16.247.222`) routes from Zone B; fix Docker network `172.16.247.0/24` on the Zone B backend | Only for a manual failover of the worker or relay to Zone B | Network | Requested. **Not a blocker** (worker and relay are Zone A only) |
| 7 | Allow-lists: ATG, KLIP and SMTP owners accept the new Zone B addresses (172.28.96.50 and .51) as well as 172.28.80.x | A Zone B node is refused otherwise | JPS owner | To confirm with the owners |
| 8 | Database TLS (v4 R7): infra enables TLS on the ApsaraDB instances, then `DATABASE_SSL` plus the CA file on the nodes | **The staging RDS rejects TLS** ("The server does not support SSL connections"), found on the 4 Dec pilot; the production RDS is untested. Until TLS is enabled the apps stay on `DATABASE_SSL=disable`, as today | Infra / JPS owner | Open: ask infra to enable TLS and give the CA file |
| 9 | Zone B pilot passed: failover (no failed requests), database drop, each email once in Mailpit, two API containers healthy | Infra's gate before ALB onboarding | JPS owner | Blocked by item 1 |
| 10 | Production settings for Zone B provisioned securely (same `JWT_SECRET`, `SSO_TOKEN_SECRET`, `NOTIFICATION_ENCRYPTION_KEY` as Zone A; never copied between zones) | A different key breaks logins and stored secrets once Zone B serves traffic | JPS owner | Later |
| 11 | Host cron lines stopped before `JPS_ROLE=worker`, and `JPS_SCHEDULER_TZ` matches the host | Jobs would be scheduled twice or at the wrong hour | JPS owner | Only if the worker replaces cron |
| 12 | First real partner webhook after Phase 1 shows `sent` with `Tries 1` | First live test of the claim code | JPS owner | Waiting for a webhook |
| 13 | Hostname and callback list sent to infra | Cutover and DNS | JPS owner | Later |
| 14 | DR in Zone C: image start-up (D5), file copy (D6), RTO, SMTP relay for DR | Zone-outage recovery | Infra | Open (infra decisions) |
| 15 | API Gateway for partner APIs (D11) | Not built; partners keep today's path | Infra | Not a blocker |

## Go-live day (infra-led, JPS last in the order)

1. Both nodes healthy; Zone B weight 0 in the ALB server group.
2. Raise Zone B weight 10, 50, 100 percent over a working day; watch logs, database connections, emails.
3. Stop one frontend and one backend: the app still works, files visible from both nodes, jobs ran once.
4. Rollback: Zone B weight 0, or the old DNS record. Keep the old path for 7 days.
