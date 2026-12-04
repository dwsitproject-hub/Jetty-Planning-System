# JPS Zone B HA pilot: results and findings

Date: 4 December 2026. App: Jetty Planning System (JPS). Branch `HA` (code at `39fd4fa`). Guideline: Application Team Guideline v4, "Zone B pilot recipe".
Related: [HA-APIGW-READINESS-PLAN.md](HA-APIGW-READINESS-PLAN.md), [HA-GOLIVE-CHECKLIST.md](HA-GOLIVE-CHECKLIST.md), kit in `deploy/zone-b-pilot/`.

## Summary

JPS runs on two backend containers behind one frontend nginx on the Zone B servers. Stopping a backend under load caused **no failed requests** (120 of 120), a dropped database connection recovered by itself (30 of 30), and a browser session continued after each backend was stopped in turn. The pilot used the existing **staging database** and made **no database changes**. Production, Zone A and the Zone B database were not touched.

Not covered: jobs run once on two nodes, the shared upload folder, a rolling deploy under load, and the ALB test with the new domain. See "Not tested".

## Setup

| Item | Value |
|---|---|
| Backend node | ZoneB-ECS-DB `172.28.96.51`: two API containers (ports 13101, 13102), `JPS_ROLE=api` (no background jobs), Mailpit (UI on 127.0.0.1:8026) |
| Frontend node | ZoneB-ECS-App `172.28.96.50`: one nginx container on port 8084 forwarding `/api` and `/auth` to both backends, with failover |
| Database | The existing staging `jps_db` (migration 160). No copy, no migration run, no production data |
| Isolation | Hub SSO off, DataHub off, partner webhooks off, mail to Mailpit, new random secrets, local upload volume |
| Docker network | `192.168.240.0/24` on both nodes (pinned, outside 172.16.0.0/12) |
| Memory caps | 400 MB per API container, 64 MB Mailpit |
| Settings | `/opt/jps-pilot/jps-pilot.env` on each node, outside the code checkout; code in `/opt/jetty-planning-system-pilot` |

## Results

| Test | Result |
|---|---|
| Pre-flight (both nodes) | Passed: settings, ports, subnet, internet, database host |
| Both API containers healthy | Yes. `/health/ready` checks the database; both `healthy` |
| Baseline through the frontend | 120 requests, all HTTP 200 |
| **Failover:** stop one API container (`jps-pilot-be-jps-pilot-api-1-1`) while 120 requests run | **120 of 120 HTTP 200**; the container restarted and became healthy |
| **Database drop:** end only the pilot's own connections (2 ended) | **30 of 30 HTTP 200** afterwards; the APIs reconnected without a restart |
| Browser login and navigation through the frontend | Works (Live Ops, other pages) |
| **Session across nodes:** log in (served by api-1), stop api-1 | api-2, which never saw the login, accepted the session: Live Ops (Last updated 17:18 to 17:20), Allocation & Berthing, At-Berth Executions and Admin loaded |
| Reverse: restart api-1, stop api-2 | The session continued on api-1 (Live Ops, Last updated 17:22); both nodes restored and healthy afterwards |
| Log review after all tests | Only expected lines: the pool reporting the connections ended by the database-drop test ("terminating connection due to administrator command", discarded and replaced) and one failed login (a wrong password typed by the tester). No error or fatal lines |
| Graceful stop | Containers exit with code 0 (local test, 25 s limit) |

The first run of the failover test was **invalid**: the script named a container that does not exist (Compose prefixes names with the project name). The script now aborts when the stop fails; the numbers above are from the fixed version.

## Findings and fixes (JPS kit)

| Finding | Fix |
|---|---|
| `release.sh` stopped silently when a settings key was missing (frontend file has no backend keys) | A missing key now gives an empty value |
| Failover test used the wrong container name, so its first result proved nothing | Real name used; aborts on failure |
| Port 8083, the kit's default, was already used by another team's pilot | Pre-flight checks ports; 8084 chosen; browser origin updated on the backend |
| Docker subnet `192.168.251.0/24` was taken by another team | Pre-flight checks routes; `192.168.240.0/24` chosen |
| `sslmode=require` fails on the node-pg driver (it also checks the certificate) | Set TLS mode and CA explicitly (`DATABASE_SSL`, `DATABASE_SSL_CA`) |
| **The staging RDS does not support TLS** ("The server does not support SSL connections") | Pilot runs with `DATABASE_SSL=disable`, as staging and production do today |

## Findings for infra and network

1. **TLS on ApsaraDB:** the staging RDS rejects TLS. v4 rule R7 (TLS on) cannot be met until it is enabled on the instances; the production RDS is untested.
2. **Leftovers from the Zone B clones:** copied production cron lines are still active on the backend (Plantation refresh three times a day Monday to Saturday, TAS database backup, PM database dump, weekly Docker cleanup); `/opt/jetty-planning-system` still exists and holds copied production settings (rotate those secrets); copied production frontends and the host nginx are still running on the frontend node.
3. **Sizing:** the frontend node has 3.4 GiB of RAM, not the 8 GiB in the server list.
4. **Browser access:** the first browser attempt to `172.28.96.50:8084` timed out; later it worked. The cause was not identified (office route or a security-group rule). Please confirm that the whole Zone B subnet is reachable from the office.
5. **Docker networks** on the Zone B hosts overlap plant ranges (`172.16.247.0/24` to `172.16.250.0/24`) and the Zone B vSwitch (`172.31.0.0/16`) on the old clone; the new servers should keep apps off those ranges.

## Deviations from the guideline

- The pilot started while other teams' copied containers and cron lines were still on the Zone B servers (infra had stopped the copied backends). The JPS copies were stopped by the JPS owner; JPS's own containers, network, ports and database use are isolated.
- The pilot database is the **existing staging `jps_db`**, not a separate copy restored from production (team decision of 3 December: no production data, no database changes).
- TLS to the database is off (see Findings).

## Not tested

| Item | Why | Plan |
|---|---|---|
| Jobs run once on two nodes (emails, webhooks, ATG jobs) | A live test needs nodes that run the background loops, which on the staging database would poll ATG sources, purge samples and take staging's queued emails. That would change the staging database | Covered by automated two-node tests against a real database (claims, locks, job ownership); repeat live when a separate database is agreed |
| File round-trip (upload on one node, download on the other) | Shared upload folder deferred by the team | Go-live checklist item 2 |
| Rolling deploy under load | Not run yet | Next, optional |
| ALB test hostname, ALB health checks, weight 0/100 | Waits for the new test domain from infra | Go-live checklist |

## Conclusion

The JPS build is ready for ALB onboarding on the test domain once infra provides the hostname and ALB address. Before real users reach Zone B, the open items in the go-live checklist must be closed, in particular shared uploads, the database TLS decision, and removal of the copied production leftovers on the Zone B servers.
