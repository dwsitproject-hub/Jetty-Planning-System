# JPS Zone B pilot kit

Runs the new JPS build on the **Zone B servers only** (FE 172.28.96.50, BE 172.28.96.51) with **two API containers**,
against the **staging** database, completely cut off from production (Application Team Guideline v4, "Zone B pilot recipe").
Work happens on branch `HA`. Zone A, the production database and the Zone B database are not touched.

| Thing | Pilot setting |
|---|---|
| Database | The existing staging `jps_db` on the staging RDS. We change nothing in it (no copy, no migration needed: it is at migration 160) |
| E-mail | Mailpit container, UI on `127.0.0.1:8026` only |
| Hub SSO, DataHub, partner webhooks | Off; sign in with a local account |
| Files | Local volume, mount check off (no Synology in the pilot) |
| Background jobs | None on the API containers (`JPS_ROLE=api`); no worker unless you start it on purpose |
| Ports | BE `13101` / `13102`, FE `8083`, Mailpit UI `8026` (checked by `preflight.sh`) |
| Docker network | Pinned to `192.168.251.0/24` |
| Settings | `/opt/jps-pilot/jps-pilot.env`, outside the code checkout |
| Test address | Direct: `http://172.28.96.50:8083`. Test domain: a hosts-file line on your PC (below) |

## Before you start

1. **The Zone B servers must be clean.** They were rebuilt on 4 Dec (frontend 172.28.96.50, backend 172.28.96.51, 8 GiB each). Still check `docker ps -a`, `crontab -l` and the host nginx on both: no production containers, no JPS cron lines. Anything copied from Zone A is infra's to remove first.
2. Docker, git and Compose v2 installed; GitHub and Docker Hub reachable.
3. This node is allowed to connect to the staging RDS.
4. A free /24 registered with infra (default `192.168.251.0/24`).

## Steps

```bash
# 1. On BOTH nodes: code checkout (branch HA) and settings
git clone -b HA https://github.com/dwsitproject-hub/Jetty-Planning-System.git /opt/jetty-planning-system-pilot
mkdir -p /opt/jps-pilot && chmod 700 /opt/jps-pilot
# backend node (172.28.96.51):
cp /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/pilot.env.example /opt/jps-pilot/jps-pilot.env      # then fill every CHANGE_ME
# frontend node (172.28.96.50): a small file with no secrets
cp /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/pilot-fe.env.example /opt/jps-pilot/jps-pilot.env

# 2. Pre-flight (fix every FAIL)
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/preflight.sh be     # on 172.28.96.51
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/preflight.sh fe     # on 172.28.96.50

# 3. Deploy: backend first, then frontend
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/release.sh be HA    # BE node
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/release.sh fe HA    # FE node

# 4. Checks (from the FE node)
export FE_URL=http://172.28.96.50:8083 BE_NODE_SSH=root@172.28.96.51
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/ha-check.sh
```

`release.sh be` skips the migrate step by default, so the database is not written to. Set `RUN_MIGRATE=1` only if a new migration is ever needed.
There is no database copy step. `copy-db.sh` is optional and only for a separate staging-to-staging copy; it refuses the production RDS.

## Using the new test domain

Infra gives a test hostname and the address it points to (ALB Local, for the office: Zone A `172.28.92.68`, Zone B `172.28.103.207`; ALB Internet: Zone A `172.28.92.71`, Zone B `172.28.103.210`). On your PC, as administrator, add one line to
`C:\Windows\System32\drivers\etc\hosts`:

```
<ALB address>  <test hostname>
```

then run `ipconfig /flushdns` and open `http://<test hostname>`. Put the same hostname in `CORS_ORIGIN` and `JPS_PUBLIC_ORIGIN` in the pilot settings. Remove the hosts line after testing.

## Also check by hand, and keep the output

- **Jobs run once:** start the worker (`--profile worker up -d jps-pilot-worker`), trigger a notification, and see each e-mail **once** in Mailpit.
- **Failover and database drop:** `ha-check.sh` stops `jps-pilot-be-jps-pilot-api-1-1` under load, then runs `db-drop.sh` (ends only the connections named `jps-pilot-*`; no data is written) and prints the request results. A failed stop makes the test stop with an error instead of printing a misleading result.
- **Login:** use an existing staging user, or create a local test user; do not use Hub SSO.
- **Nothing reached production:** the Hub login is not offered, Mailpit holds all mail, no partner got a webhook.

## Clean up when finished

```bash
docker compose -f deploy/zone-b-pilot/docker-compose.pilot.backend.yml down      # BE node (do not use -v unless you want the upload volume gone)
docker compose -f deploy/zone-b-pilot/docker-compose.pilot.frontend.yml down     # FE node
# remove /opt/jps-pilot/ (it holds the settings and secrets)
```
