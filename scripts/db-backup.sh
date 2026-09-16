#!/usr/bin/env bash
#
# db-backup.sh — Respaldo de MongoDB en formato archive+gzip.
#
# POR QUÉ ASÍ:
#   El respaldo anterior (/home/admin/Master_PUMP/respaldo_septiembre.archive.gz)
#   se generó con MongoDB 8.0.23 contra un server 7.0.42. `mongorestore` lo
#   rechaza parcialmente ("Cross-version dump & restore is unsupported") y aborta
#   al recrear índices — un respaldo que no se puede restaurar en caliente no es
#   un respaldo. Este script usa el `mongodump` del server actual y deja un
#   manifiesto con la versión, para que la incompatibilidad se detecte al crear
#   el respaldo y no el día que hace falta.
#
# USO:
#   ./scripts/db-backup.sh
#   BACKUP_DIR=/otra/ruta ./scripts/db-backup.sh
#
set -euo pipefail

URI="${MONGO_URI:-mongodb://127.0.0.1:27017}"
DB="${BACKUP_DB:-master_pump}"
DEST="${BACKUP_DIR:-/home/admin/Master_PUMP}"
STAMP="$(date -u +%Y-%m-%d_%H%M%S)"
OUT="$DEST/backup_${DB}_${STAMP}.archive.gz"
MANIFEST="$OUT.manifest"

mkdir -p "$DEST"

echo "[db-backup] mongodump -> $OUT"
mongodump --uri="$URI" --db="$DB" --archive="$OUT" --gzip

{
  echo "db=$DB"
  echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "host=$(hostname)"
  echo "mongodump=$(mongodump --version | head -1)"
  echo "source_server=$(mongod --version 2>/dev/null | head -1)"
  echo "size_bytes=$(stat -c%s "$OUT")"
  echo "sha256=$(sha256sum "$OUT" | cut -d' ' -f1)"
} > "$MANIFEST"

echo "[db-backup] OK"
cat "$MANIFEST"
