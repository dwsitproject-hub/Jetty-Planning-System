#!/usr/bin/env bash
# Pre-flight for the JPS Zone B pilot. Fails on unfilled values, a pilot that could reach production,
# taken ports, a Docker subnet that clashes with a route, and missing internet or database access.
#   bash deploy/zone-b-pilot/preflight.sh be     # on the backend node
#   bash deploy/zone-b-pilot/preflight.sh fe     # on the frontend node
set -uo pipefail

ROLE="${1:?usage: preflight.sh be|fe}"
ENV_FILE="${JPS_ENV_FILE:-/opt/jps-pilot/jps-pilot.env}"
PROD_RDS_HOST="pgm-d9jn3khh0b3907w4"
STAGING_RDS_HOST="pgm-d9jx9o06qae8gf3h"
FAIL=0
ok()  { echo "  OK    $*"; }
bad() { echo "  FAIL  $*"; FAIL=1; }

[ -f "$ENV_FILE" ] || { echo "Missing $ENV_FILE (copy deploy/zone-b-pilot/pilot.env.example there and fill it in)"; exit 1; }
get() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2-; }

echo "== settings ($ENV_FILE)"
if grep -q 'CHANGE_ME' "$ENV_FILE"; then bad "unfilled CHANGE_ME values"; else ok "no CHANGE_ME left"; fi
if [ "$ROLE" = "be" ]; then
  [ "$(get SSO_OIDC_ENABLED)" = "false" ] && ok "Hub SSO is off" || bad "SSO_OIDC_ENABLED must be false in the pilot"
  [ "$(get SMTP_HOST)" = "jps-pilot-mailpit" ] && ok "mail goes to Mailpit" || bad "SMTP_HOST must be jps-pilot-mailpit"
  [ "$(get DHM_WEBHOOK_ENABLED)" = "false" ] && ok "DataHub webhook is off" || bad "DHM_WEBHOOK_ENABLED must be false"
  case "$(get DATABASE_URL)" in *"$PROD_RDS_HOST"*) bad "DATABASE_URL points at the PRODUCTION RDS";; *) ok "not the production RDS";; esac
  case "$(get DATABASE_URL)" in *"$STAGING_RDS_HOST"*"/jps_db"*) ok "database is the staging jps_db";; *) bad "DATABASE_URL must be the staging RDS ($STAGING_RDS_HOST), database jps_db";; esac
else
  [ -n "$(get BACKEND_SERVERS)" ] && ok "backends: $(get BACKEND_SERVERS)" || bad "BACKEND_SERVERS is not set"
  [ -n "$(get JPS_BIND_IP)" ] && ok "bind address $(get JPS_BIND_IP)" || bad "JPS_BIND_IP is not set"
fi

echo "== ports"
if [ "$ROLE" = "be" ]; then
  PORT_KEYS="JPS_PILOT_API_PORT_1 JPS_PILOT_API_PORT_2 JPS_PILOT_MAILPIT_UI_PORT"
  # One API container on this node (Zone A Test backend): no second API port.
  if [ "$(get JPS_PILOT_API_COUNT)" = "1" ]; then PORT_KEYS="JPS_PILOT_API_PORT_1 JPS_PILOT_MAILPIT_UI_PORT"; fi
else
  PORT_KEYS="JPS_PILOT_FE_PORT"
fi
if ! command -v ss >/dev/null 2>&1; then bad "ss is not installed (apt install iproute2); cannot check ports"; PORT_KEYS=""; fi
for key in $PORT_KEYS; do
  port="$(get "$key")"
  [ "$key" = "JPS_PILOT_FE_PORT" ] && port="${port:-8083}"
  if [ -z "$port" ]; then bad "$key is not set"; continue; fi
  if ss -ltn | awk '{print $4}' | grep -Eq "[:.]${port}$"; then
    bad "port $port ($key) is already in use"
  else
    ok "port $port ($key) is free"
  fi
done

echo "== docker subnet"
subnet="$(get JPS_SUBNET)"
case "$subnet" in
  172.1[6-9].*|172.2[0-9].*|172.3[0-1].*) bad "$subnet is inside 172.16.0.0/12 (the VPC)";;
  "") bad "JPS_SUBNET is not set";;
  *)
    prefix="${subnet%.*}"
    if ip route | grep -q "^${prefix}\."; then bad "$subnet clashes with an existing route"; else ok "$subnet does not clash with any route"; fi
    ;;
esac

echo "== internet"
for host in github.com registry-1.docker.io; do
  if timeout 5 bash -c "</dev/tcp/${host}/443" 2>/dev/null; then ok "$host reachable"; else bad "$host not reachable"; fi
done

if [ "$ROLE" = "be" ]; then
  echo "== database"
  url="$(get DATABASE_URL)"
  host="$(echo "$url" | sed -E 's#^[a-z]+://[^@]*@([^:/]+).*#\1#')"
  port="$(echo "$url" | sed -nE 's#^[a-z]+://[^@]*@[^:/]+:([0-9]+).*#\1#p')"
  port="${port:-5432}"
  if timeout 5 bash -c "</dev/tcp/${host}/${port}" 2>/dev/null; then
    ok "database host reachable"
  else
    bad "database host $host:$port not reachable (whitelist this node on the staging RDS)"
  fi
fi

echo
if [ "$FAIL" = 0 ]; then echo "PRE-FLIGHT PASSED"; else echo "PRE-FLIGHT FAILED"; fi
exit "$FAIL"
