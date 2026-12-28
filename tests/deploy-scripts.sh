#!/usr/bin/env bash
# Checks the backup, restore and watchdog scripts. Never touches the live portal.
#   bash tests/deploy-scripts.sh cli              deploy/atec-portal, with stand-ins for docker, curl and logger
#   bash tests/deploy-scripts.sh db <container>   deploy/backup.sh and a real restore, in a throwaway Postgres
#                                                 container that holds a migrated "portal" database
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
BAD=0
ok() { if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1"; BAD=1; fi; }

cli() {
  mkdir -p "$T/bin" "$T/app/backups"
  # docker: logs every call; pg_dump/pg_restore succeed or fail as the test asks.
  cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$T/calls"
case "$*" in
  *pg_dump*) echo DATA; exit "${DUMP_EXIT:-0}" ;;
  *"pg_restore -f /dev/null"*) grep -q DATA ;;
  *"pg_restore -U"*) cat >/dev/null; exit "${RESTORE_EXIT:-0}" ;;
esac
EOF
  printf '#!/usr/bin/env bash\n[[ -n "${HEALTH:-}" ]] || exit 7\necho "$HEALTH"\n' > "$T/bin/curl"
  printf '#!/usr/bin/env bash\necho "$*" >> "$T/log"\n' > "$T/bin/logger"
  chmod +x "$T/bin/"*
  export T PATH="$T/bin:$PATH" APP_DIR="$T/app" LOCK="$T/lock" WATCHDOG_RECHECK=0
  local P="$ROOT/deploy/atec-portal"
  reset() { : > "$T/calls"; : > "$T/log"; }

  echo "watchdog"
  reset; HEALTH='{"ok":true,"db":true,"worker":true}' bash "$P" watchdog
  ok "healthy: nothing is restarted" '[[ ! -s $T/calls ]]'
  reset; HEALTH='{"ok":true,"db":true,"worker":false}' bash "$P" watchdog
  ok "stale worker: only the worker is restarted" 'grep -qx "compose restart worker" $T/calls && [[ $(wc -l < $T/calls) == 1 ]]'
  reset; HEALTH='' bash "$P" watchdog
  ok "portal down: web and worker are restarted" 'grep -qx "compose restart web worker" $T/calls'
  reset; ( flock 9; HEALTH='' bash "$P" watchdog 9>&- ) 9>"$T/lock"
  ok "during a restore: it stands back" '[[ ! -s $T/calls ]]'

  echo "backup"
  reset; bash "$P" backup >/dev/null
  ok "a good backup is saved" '[[ $(ls $T/app/backups/*.dump | wc -l) == 1 ]]'
  rm -f "$T/app/backups/"*
  DUMP_EXIT=1 bash "$P" backup >/dev/null; RC=$?
  ok "a failed backup leaves no file and reports failure" '[[ $RC != 0 && -z $(ls -A $T/app/backups) ]]'

  echo "restore"
  echo DATA > "$T/app/backups/good.dump"; echo half > "$T/app/backups/cut.dump"
  reset; echo RESTORE | bash "$P" restore backups/cut.dump >/dev/null; RC=$?
  ok "an incomplete file is refused before anything stops" '[[ $RC != 0 ]] && ! grep -q "compose stop" $T/calls'
  reset; echo RESTORE | bash "$P" restore backups/good.dump >/dev/null; RC=$?
  ok "a good file: stop, restore, start, fresh backup" '[[ $RC == 0 ]] && grep -q "compose stop web worker" $T/calls && grep -q "single-transaction" $T/calls && grep -qx "compose up -d web worker" $T/calls && grep -qx "compose restart backup" $T/calls'
  reset; echo RESTORE | RESTORE_EXIT=1 bash "$P" restore backups/good.dump >/dev/null; RC=$?
  ok "a failed restore starts the portal again and reports failure" '[[ $RC != 0 ]] && grep -qx "compose up -d web worker" $T/calls'
  reset; echo RESTORE | DUMP_EXIT=1 bash "$P" restore backups/good.dump >/dev/null; RC=$?
  ok "no safety backup, no restore" '[[ $RC != 0 ]] && ! grep -q "compose stop" $T/calls'
}

db() {
  local C=$1
  sql() { docker exec "$C" psql -U portal -d portal -tAc "$1"; }
  row() { sql "select consecutive_errors, last_success_at is not null, coalesce(last_error,'') from integration_health where key='backup'"; }
  docker exec "$C" sh -c 'mkdir -p /backups /fake && grep -q " db$" /etc/hosts || echo "127.0.0.1 db" >> /etc/hosts'
  docker cp -q "$ROOT/deploy/backup.sh" "$C:/backup.sh"
  # A stand-in pg_dump that writes half a file and then fails, like a full disk.
  docker exec "$C" sh -c 'printf "#!/bin/sh\nfor a; do last=\$a; done\necho half > \"\$last\"\necho \"No space left on device\" >&2\nexit 1\n" > /fake/pg_dump; chmod +x /fake/pg_dump'

  echo "nightly backup"
  docker exec "$C" sh /backup.sh >/dev/null
  ok "succeeds, one complete file, recorded" '[[ $(docker exec $C sh -c "ls /backups") == portal-*Z.dump && $(row) == "0|t|" ]]'
  docker exec -e PATH=/fake:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin "$C" sh /backup.sh >/dev/null 2>&1; RC=$?
  ok "a failure leaves no half file, reports failure and records why" '[[ $RC != 0 && $(docker exec $C sh -c "ls /backups | wc -l" | tr -d " ") == 1 && $(row) == "1|t|could not write the backup: No space left on device"* ]]'

  echo "real restore"
  local BEFORE; BEFORE=$(sql "select count(*) from pg_tables where schemaname='public'")
  sql "update integration_health set label='changed' where key='backup'" >/dev/null
  docker exec "$C" sh -c 'cat /backups/portal-*Z.dump | pg_restore -U portal -d portal --clean --if-exists --single-transaction'; RC=$?
  ok "the whole database restores in one step" '[[ $RC == 0 && $(sql "select count(*) from integration_health where label='"'changed'"'") == 0 && $BEFORE -gt 20 ]]'
}

case "${1:-}" in
  cli) cli ;;
  db) db "${2:?container name}" ;;
  *) echo "usage: $0 cli | db <container>"; exit 2 ;;
esac
[[ $BAD == 0 ]] || { echo "DEPLOY-SCRIPTS-FAILED ($1)"; exit 1; }
echo "DEPLOY-SCRIPTS-OK ($1)"
