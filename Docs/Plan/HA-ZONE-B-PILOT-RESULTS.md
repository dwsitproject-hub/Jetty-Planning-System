# JPS HA pilot results (through the shared ALB)

Date: 2026-12-09. Branch: `HA` (tip d393a08 or later). Test hostname: `jps-ha.energi-up.com` (plain HTTP, internal test).
Environment: staging database only (no production, no Zone B database). Pilot containers only.

## Setup under test

Users -> ALB Internet (web group) -> frontend nginx (Zone B 172.28.96.50:8084, Zone A Test 172.28.85.50:8084)
-> ALB-Local internal listener 13100 -> api group (Zone B 172.28.96.51:13101, Zone A Test 172.28.85.51:13102) -> staging database.

- Frontends use `BACKEND_SERVERS=<ALB-Local A>:13100,<ALB-Local B>:13100`; backends use `TRUST_PROXY=2`, `JPS_ROLE=api` (no workers), distinct instance ids per node.
- Health checks: web `HEAD /health`, api `GET /health/ready`, 2 s interval / 2 s timeout / thresholds 2 and 2.
- Listener 13100 reachable only from the two frontend addresses (frontend 200, backend 000, proven both ways).

## Results

| Test | Result | Evidence |
|---|---|---|
| Both ALB Internet addresses answer | Pass | 200 on both, with the Host header |
| Load split over both frontends | Pass | 40 requests: 25 Zone B, 15 Zone A Test |
| API through ALB | Pass | 40/40 `200` |
| Browser login and Live Ops via the hostname | Pass | real staging data shown, ATG sync 4/4 |
| Page reload and navigation while one frontend is down | Pass | no sign-out, pages loaded |
| One frontend down (from inside the network) | Pass with a blip | 148/150 `200`, 2 failures at the stop |
| One backend down, Zone B | Pass | 150/150 `200` |
| One backend down, Zone A Test | Pass | 150/150 `200` |
| Whole Zone A Test down (frontend + backend together) | Pass with a blip | 298/300 `200`, 2 failures in a 6 s window, Zone B carried everything |
| Whole Zone B down (frontend + backend together, 45 s) | Pass with a blip | 297/300 `200`, 3 failures in an 8 s window (10 s to 17 s), Zone A Test carried everything |
| Recovery after each test | Pass | all containers back to `healthy`, nothing left stopped |

## Not yet tested

- All backends down then up (T4), database connection drop (T6, deliberately skipped for now: shared staging database, to agree with the DBA first).
- A long steady-state run on one zone and a load test.
- Jetty Live WebSocket through the ALB (Zone A only for now).
- Uploads shared between nodes (Synology deferred, needed for go-live).

## Findings

| # | Finding | Owner | Status |
|---|---|---|---|
| 1 | Laptop/VPN to ALB path dropped intermittently (long runs of `000` from the laptop while the same test from a server was clean). Not caused by JPS or the ALB. | Network team | Open |
| 2 | Public hostname has no DNS record; testers need a hosts line (needs admin) or a local resolver override. | Infra | Open |
| 3 | Access restriction on the public hostname (it serves staging data and local logins). | Infra | Open |
| 4 | FE can still reach BE directly inside KPN-EUP (production needs one security group per role). | Infra | Open |
| 5 | Staging database has no TLS (`DATABASE_SSL=disable`). Required for go-live. | Infra / DBA | Open |
| 6 | nginx `fail_timeout` is 5 s, guideline says 10 s (minor). | JPS | Open |
| 7 | Zone A Test backend server still has leftovers from other uses (production cron, `/opt/jetty-planning-system`, Synology mounts). Not touched. | Infra / owners | Open |
| 8 | Port register entries and office/VPN route to 172.28.96.0/20 still to confirm. | Infra | Open |

## Lessons (operational)

- Copying settings files through the terminal corrupts them (wrapped lines insert spaces, prompt text gets pasted). Type secrets by hand on each server.
- A container keeps the environment it was created with: remove and redeploy after changing settings.
- Test from a server inside the network. A laptop on VPN adds its own failures.

## Test scripts (branch HA, `deploy/zone-b-pilot/`)

- `alb-failover-test.sh <container>`: one container down, load from the same server.
- `alb-zone-load.sh` and `alb-zone-node.sh <container>`: whole-zone test (load on one zone, nodes of the other zone stopped on Enter).
