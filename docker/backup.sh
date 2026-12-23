#!/bin/sh
# Nightly PostgreSQL backup. Runs inside the `backup` container
# (docker-compose.prod.yml), which `scripts/deploy.sh` keeps running.
#
#   backup.sh             make a backup now
#   backup.sh --if-stale  only when the newest one is over 20 h old (container start)
#   backup.sh --check     exit 0 if the newest one is under 26 h old (healthcheck)
#
# A dump is written as *.partial and renamed only after pg_dump succeeded AND
# pg_restore can read it, so every file ending in .dump is a complete backup.
# (The first version piped pg_dump into gzip, which hid pg_dump's exit code: a
# failed dump was reported as a success and then old backups were deleted.)
#
# Restore into an EMPTY database:
#   docker cp <backup container>:/backups/<file>.dump . && pg_restore --no-owner -d <db> <file>.dump
set -u
umask 077

DIR="${BACKUP_DIR:-/backups}"
DAYS="${BACKUP_RETENTION_DAYS:-14}"
MIN_FREE_MB="${BACKUP_MIN_FREE_MB:-5120}"

log() { echo "[backup] $(date -u '+%Y-%m-%d %H:%M:%S') UTC $*"; }
fail() { log "ERROR: $*"; exit 1; }
newer_than() { [ -n "$(find "$DIR" -name 'postautomation_*.dump' -mmin "-$1" 2>/dev/null | head -n 1)" ]; }

case "$DAYS" in ''|*[!0-9]*) fail "BACKUP_RETENTION_DAYS must be a whole number" ;; esac

case "${1:-}" in
  --check) newer_than 1560; exit $? ;;
  --if-stale) if newer_than 1200; then log "a recent backup exists, nothing to do"; exit 0; fi ;;
  '') ;;
  *) fail "unknown option $1" ;;
esac

# One at a time. The container clears a leftover lock when it starts.
LOCK=/tmp/backup.lock
mkdir "$LOCK" 2>/dev/null || fail "another backup is running"
TMP="$DIR/.postautomation_$$.partial"
trap 'rm -f "$TMP"; rmdir "$LOCK" 2>/dev/null' EXIT
trap 'exit 1' INT TERM
rm -f "$DIR"/.postautomation_*.partial      # left by a container killed mid-dump

# The volume shares its disk with the live database: never be what fills it.
FREE_MB=$(df -Pm "$DIR" | awk 'NR==2 {print $4}')
[ "${FREE_MB:-0}" -ge "$MIN_FREE_MB" ] || fail "only ${FREE_MB} MB free, need ${MIN_FREE_MB} MB"

log "starting"
nice -n 10 pg_dump --format=custom --compress=6 --file="$TMP" || fail "pg_dump failed; older backups kept"
pg_restore --list "$TMP" | grep -q 'TABLE DATA public Post ' || fail "the dump is unreadable or has no Post table; older backups kept"

OUT="$DIR/postautomation_$(date -u +%Y%m%dT%H%M%SZ).dump"
mv "$TMP" "$OUT" || fail "could not store the dump"
log "done: $OUT ($(du -h "$OUT" | cut -f1))"

# Only reached after a good backup, so a run of failures never deletes history.
find "$DIR" -name 'postautomation_*.dump' -mtime "+$DAYS" -delete
log "kept: $(find "$DIR" -name 'postautomation_*.dump' | wc -l | tr -d ' ') backup(s), $DAYS days"
