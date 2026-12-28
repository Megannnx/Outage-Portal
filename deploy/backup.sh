#!/bin/sh
# Nightly logical backup, compressed, with rotation. Copy ./backups off-site (see docs/OPERATIONS.md).
# Every .dump file is complete: it is written as .partial, read back in full, and only then renamed.
# Each attempt is recorded in the database, so the portal can raise an alert when backups fail.
set -eu
umask 077
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
FINAL="/backups/portal-$STAMP.dump"
PART="$FINAL.partial"
ERR=$(mktemp)
trap 'rm -f "$PART" "$ERR"' EXIT

record() { psql -h db -U portal -d portal -q -v ON_ERROR_STOP=1 "$@" >/dev/null || echo "[backup] could not record the result in the portal" >&2; }
fail() {
  WHY="$1: $(tail -n 3 "$ERR" | tr '\n' ' ')"
  echo "[backup] FAILED - $WHY" >&2
  record -v why="$WHY" <<'SQL'
insert into integration_health (key, label, last_error_at, last_error, consecutive_errors)
values ('backup', 'Nightly backup', now(), left(:'why', 500), 1)
on conflict (key) do update set last_error_at = excluded.last_error_at, last_error = excluded.last_error,
  consecutive_errors = integration_health.consecutive_errors + 1;
SQL
  exit 1
}

pg_dump -h db -U portal -d portal -Fc -f "$PART" 2>"$ERR" || fail "could not write the backup"
pg_restore -f /dev/null "$PART" 2>"$ERR" || fail "the backup could not be read back"
mv "$PART" "$FINAL" 2>"$ERR" || fail "could not save the backup"

record -v file="${FINAL##*/}" -v bytes="$(wc -c < "$FINAL" | tr -d ' ')" <<'SQL'
insert into integration_health (key, label, last_success_at, consecutive_errors, meta)
values ('backup', 'Nightly backup', now(), 0, jsonb_build_object('file', :'file', 'bytes', (:'bytes')::bigint))
on conflict (key) do update set last_success_at = excluded.last_success_at, consecutive_errors = 0, meta = excluded.meta;
SQL
find /backups -name 'portal-*.dump' -mtime +"${BACKUP_KEEP_DAYS:-30}" -delete
find /backups -name 'portal-*.partial' -mmin +720 -delete
echo "[backup] portal-$STAMP.dump written"
