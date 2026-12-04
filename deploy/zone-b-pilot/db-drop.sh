#!/usr/bin/env bash
# Database-drop test for the pilot: end ONLY the pilot's own connections to the staging database
# (application name jps-pilot-*, set through PGAPPNAME in the pilot compose). The staging server's own
# connections and all data are untouched; nothing is written. The pilot APIs must reconnect by themselves.
# Reads the connection from the pilot settings file; refuses the production RDS.
set -euo pipefail

ENV_FILE="${JPS_ENV_FILE:-/opt/jps-pilot/jps-pilot.env}"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
PROD_RDS_HOST="pgm-d9jn3khh0b3907w4"

url="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | tail -1 | cut -d= -f2-)"
user="$(echo "$url" | sed -E 's#^[a-z]+://([^:]+):.*#\1#')"
host="$(echo "$url" | sed -E 's#^[a-z]+://[^@]*@([^:/]+).*#\1#')"
db="$(echo "$url" | sed -E 's#.*/([^/?]+)(\?.*)?$#\1#')"
pw="$(echo "$url" | sed -E 's#^[a-z]+://[^:]+:([^@]*)@.*#\1#' | python3 -c 'import sys,urllib.parse;print(urllib.parse.unquote(sys.stdin.read().strip()))')"

case "$host" in *"$PROD_RDS_HOST"*) echo "Refusing: the production RDS must not be used here"; exit 1;; esac
[ "$db" = "jps_db" ] || { echo "Refusing: expected the staging database jps_db (got $db)"; exit 1; }

PGPASSWORD="$pw" docker run --rm --network host -e PGPASSWORD "$PG_IMAGE" \
  psql -h "$host" -U "$user" -d "$db" -v ON_ERROR_STOP=1 -At \
  -c "SELECT 'pilot connections before: ' || count(*) FROM pg_stat_activity WHERE datname = '$db' AND application_name LIKE 'jps-pilot-%'" \
  -c "SELECT 'ended: ' || count(*) FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$db' AND application_name LIKE 'jps-pilot-%' AND pid <> pg_backend_pid()) t"
unset pw
