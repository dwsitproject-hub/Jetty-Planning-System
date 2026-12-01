# JPS Zone B pilot kit

Runs the new JPS build on the Zone B servers (FE 172.31.96.50, BE 172.31.96.51) with **two API containers**,
completely cut off from production (Application Team Guideline v4, "Zone B pilot recipe").

| Thing | Pilot setting |
|---|---|
| Database | `jps_pilot` on the **staging** RDS, restored from a production dump (`copy-db.sh`) |
| E-mail | Mailpit container, UI on `127.0.0.1:8026` only |
| Hub SSO, DataHub, partner webhooks | Off; sign in with a local account |
| Files | Local volume, mount check off (no Synology route to Zone B yet) |
| Ports | BE `13101` / `13102`, FE `8083`, Mailpit UI `8026` (checked by `preflight.sh`) |
| Docker network | Pinned to `192.168.251.0/24` |
| Settings | `/opt/jps-pilot/jps-pilot.env`, outside the code checkout |

## Before you start

1. **The Zone B servers must be clean.** `docker ps -a` and `crontab -l` on both: no production containers, no JPS cron lines. Stop anything copied from Zone A first.
2. Docker, git and Compose v2 installed; GitHub and Docker Hub reachable.
3. This node is whitelisted on the staging RDS.
4. A free /24 registered with infra (default `192.168.251.0/24`).

## Steps

```bash
# 1. On BOTH nodes: code checkout and settings
git clone https://github.com/dwsitproject-hub/Jetty-Planning-System.git /opt/jetty-planning-system-pilot
mkdir -p /opt/jps-pilot && chmod 700 /opt/jps-pilot
cp /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/pilot.env.example /opt/jps-pilot/jps-pilot.env
nano /opt/jps-pilot/jps-pilot.env        # fill every CHANGE_ME; add BACKEND_SERVERS and JPS_PILOT_FE_PORT on the FE node

# 2. Pre-flight (fix every FAIL)
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/preflight.sh be     # on 172.31.96.51
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/preflight.sh fe     # on 172.31.96.50

# 3. Pilot database (on the BE node): dump production (read-only) and restore into jps_pilot on the staging RDS
export SRC_HOST=<production rds host> SRC_USER=postgres SRC_DB=jps_db
export DST_HOST=<staging rds host>    DST_USER=postgres DST_DB=jps_pilot
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/copy-db.sh

# 4. Deploy: backend first, then frontend
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/release.sh be <branch>   # BE node
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/release.sh fe <branch>   # FE node

# 5. Checks (from the FE node)
export FE_URL=http://172.31.96.50:8083 BE_NODE_SSH=root@172.31.96.51
bash /opt/jetty-planning-system-pilot/deploy/zone-b-pilot/ha-check.sh
```

Frontend settings (FE node, in `jps-pilot.env`): `BACKEND_SERVERS=172.31.96.51:13101,172.31.96.51:13102` and `JPS_PILOT_FE_PORT=8083`.

## Also check by hand, and keep the output

- **Jobs run once:** start the worker (`--profile worker up -d jps-pilot-worker`), queue test e-mails (Admin > Notification Settings > Send test email, or trigger a notification), and see each e-mail **once** in Mailpit.
- **Files across nodes (local volume only):** with a shared volume both containers see the same folder; upload through the FE, then stop `jps-pilot-api-1` and download again.
- **Login:** create a local test user in the pilot database (the copy has none you know the password of).
- **Nothing reached production:** Hub login page is not offered, Mailpit holds all mail, no partner got a webhook.

## Clean up when finished

```bash
docker compose -f deploy/zone-b-pilot/docker-compose.pilot.backend.yml down      # BE node (keeps no -v)
docker compose -f deploy/zone-b-pilot/docker-compose.pilot.frontend.yml down     # FE node
# drop the jps_pilot database on the staging RDS, delete /opt/jps-pilot/dumps/*.dump and /opt/jps-pilot/
```
