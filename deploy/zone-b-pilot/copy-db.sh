#!/usr/bin/env bash
# NOT part of the default pilot (the pilot uses the existing staging jps_db and changes no database).
# Optional: copy the staging database into a separate jps_pilot* database on the SAME staging RDS.
# Refuses the production RDS as source or destination.
#
#   export SRC_HOST=<production rds host>  SRC_USER=postgres  SRC_DB=jps_db
#   export DST_HOST=<staging rds host>     DST_USER=postgres  DST_DB=jps_pilot
#   (passwords are asked for; or export SRC_PASSWORD / DST_PASSWORD for this shell only)
#   bash deploy/zone-b-pilot/copy-db.sh
set -euo pipefail

: "${SRC_HOST:?}" "${SRC_USER:?}" "${SRC_DB:?}" "${DST_HOST:?}" "${DST_USER:?}"
DST_DB="${DST_DB:-jps_pilot}"
SRC_PORT="${SRC_PORT:-5432}"
DST_PORT="${DST_PORT:-5432}"
PG_IMAGE="${PG_IMAGE:-postgres:18}"
DUMP_DIR="${DUMP_DIR:-/opt/jps-pilot/dumps}"

case "$DST_DB" in
  jps_pilot*) ;;
  *) echo "Refusing: destination database must be named jps_pilot*"; exit 1;;
esac
case "$SRC_HOST$DST_HOST" in *pgm-d9jn3khh0b3907w4*) echo "Refusing: the production RDS must not be used here"; exit 1;; esac

if [ -z "${SRC_PASSWORD:-}" ]; then read -rsp "Password for $SRC_USER@$SRC_HOST (production, read-only): " SRC_PASSWORD; echo; fi
if [ -z "${DST_PASSWORD:-}" ]; then read -rsp "Password for $DST_USER@$DST_HOST (staging): " DST_PASSWORD; echo; fi

mkdir -p "$DUMP_DIR"
chmod 700 "$DUMP_DIR"
DUMP="jps_src_$(date +%Y%m%d_%H%M%S).dump"

# The password is passed to the container by name, not on the command line.
pgrun() { docker run --rm --network host -v "$DUMP_DIR:/dump" -e PGPASSWORD "$PG_IMAGE" "$@"; }

echo "== 1/4 dump production ($SRC_HOST/$SRC_DB), read-only"
PGPASSWORD="$SRC_PASSWORD" pgrun pg_dump -h "$SRC_HOST" -p "$SRC_PORT" -U "$SRC_USER" -d "$SRC_DB" -Fc -f "/dump/$DUMP"
ls -lh "$DUMP_DIR/$DUMP"

echo "== 2/4 (re)create $DST_DB on $DST_HOST"
export PGPASSWORD="$DST_PASSWORD"
pgrun psql -h "$DST_HOST" -p "$DST_PORT" -U "$DST_USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$DST_DB\" WITH (FORCE)" -c "CREATE DATABASE \"$DST_DB\""

echo "== 3/4 restore (stops on a real error)"
pgrun pg_restore -h "$DST_HOST" -p "$DST_PORT" -U "$DST_USER" -d "$DST_DB" --no-owner --no-acl --exit-on-error "/dump/$DUMP"

echo "== 4/4 neutralise settings that point at real systems (inside the pilot copy only)"
docker run --rm -i --network host -e PGPASSWORD "$PG_IMAGE" \
  psql -h "$DST_HOST" -p "$DST_PORT" -U "$DST_USER" -d "$DST_DB" -v ON_ERROR_STOP=1 <<'SQL'
UPDATE datahub_config SET enabled = false, webhook_enabled = false;
UPDATE integration_webhook_endpoints SET active = false;
UPDATE integration_webhook_deliveries SET status = 'failed', last_error = 'pilot copy' WHERE status = 'pending';
UPDATE notification_deliveries SET status = 'skipped', error_text = 'pilot copy' WHERE status = 'queued';
UPDATE tank_gauging_sources SET enabled = false;
SQL
unset PGPASSWORD
echo "Done. Delete $DUMP_DIR/$DUMP when the pilot is over (it holds production data)."
