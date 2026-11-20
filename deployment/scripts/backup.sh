#!/usr/bin/env bash
# Sing AI — backup script (safe for live WAL-mode SQLite databases).
#
# Usage:
#   ./backup.sh [backup_dir]
#
# Produces a consistent snapshot with SQLite's online `VACUUM INTO`, then runs an
# integrity check. Copying the live .db file alone is NOT a valid backup; use the
# CLI or this script.
#
# Requires: sing-ai-admin CLI built for the target, sqlite3 (for integrity check).

set -euo pipefail

APP_DIR="${1:-/var/lib/sing-ai}"
BACKUP_DIR="${2:-/var/lib/sing-ai/backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="${BACKUP_DIR}/sing-ai-${STAMP}.db"

mkdir -p "${BACKUP_DIR}"

# The admin CLI 'backup' uses `VACUUM INTO`, which is consistent under WAL.
# Note: the CLI reads DATABASE_URL/SING_DATA_DIR from its environment.
SING_DATA_DIR="${APP_DIR}" sing-ai-admin backup --out "${OUT}"

echo "Integrity check:"
sqlite3 "${OUT}" "PRAGMA integrity_check;"

# Retention: keep the 14 most recent backups.
ls -1t "${BACKUP_DIR}"/sing-ai-*.db | tail -n +15 | xargs -r rm -f

echo "Backup written to ${OUT}"