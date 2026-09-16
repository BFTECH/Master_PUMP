#!/usr/bin/env bash
#
# db-restore.sh — Restauración SEGURA de un archive de mongodump.
#
# ── LOS DOS ACCIDENTES QUE ESTE SCRIPT EXISTE PARA IMPEDIR ───────────────────
#
# 1) 2026-09-15, se ejecutó:
#
#      mongorestore --archive=X --gzip \
#        --nsFrom='master_pump.fomoidentities' \
#        --nsTo='respaldo_staging.fomoidentities'
#
#    creyendo que filtraba una sola colección. `--nsFrom/--nsTo` renombran SÓLO
#    el namespace que coincide; **todos los demás del archive se restauran contra
#    su nombre original**. Escribió directo en producción: +27 756 docs en
#    `fomotradeevents` y +283 en `smartwallets`.
#
# 2) Al "arreglarlo" añadiendo `--nsInclude`, se descubrió que **`--nsInclude` se
#    IGNORA cuando se usan `--nsFrom/--nsTo`**: el restore siguió intentando
#    restaurar `immutableevents` y todas las demás colecciones. Sólo no hubo
#    escritura en producción porque cada documento chocó con su `_id` existente.
#    Es decir: la protección no vino del filtro, vino de la suerte.
#
# ── LA REGLA CORRECTA ────────────────────────────────────────────────────────
#   No confíes en `--nsInclude` para proteger producción. La seguridad tiene que
#   ser ESTRUCTURAL: remapear la base ENTERA a una base desechable.
#
#       --nsFrom="${SRC_DB}.*" --nsTo="${DEST_DB}.*"
#
#   Con eso, ningún namespace del archive puede resolverse a la base viva.
#   `--nsInclude` se sigue pasando como filtro *best-effort* (útil para acotar
#   qué te importa), pero el script asume que puede ser ignorado: el peor caso
#   posible es restaurar de más en la base desechable, nunca escribir en prod.
#
# ── GARANTÍAS ────────────────────────────────────────────────────────────────
#   1. Remapea la base completa: es imposible que un namespace llegue a prod.
#   2. Destino por defecto: `respaldo_staging` (desechable).
#   3. Se niega a usar la base viva como destino sin ALLOW_PROD_RESTORE=YES_I_KNOW.
#   4. `--noIndexRestore`: recrear índices de un dump viejo aborta el restore a
#      mitad (fue lo que pasó con `smartwallets`).
#
# USO:
#   ./scripts/db-restore.sh <archive> [base_destino] [filtro_coleccion]
#
# EJEMPLOS:
#   ./scripts/db-restore.sh /home/admin/Master_PUMP/backup_*.archive.gz
#   ./scripts/db-restore.sh /home/admin/Master_PUMP/backup_*.archive.gz respaldo_staging fomoidentities
#
# Para llevar datos a producción, NO uses mongorestore: escribe un merge
# explícito que inserte sólo lo que falta (nunca --drop).
#
set -euo pipefail

ARCHIVE="${1:?uso: db-restore.sh <archive> [base_destino] [filtro_coleccion]}"
DEST_DB="${2:-respaldo_staging}"
NS_FILTER="${3:-}"
URI="${MONGO_URI:-mongodb://127.0.0.1:27017}"
SRC_DB="${SOURCE_DB:-master_pump}"

if [ ! -f "$ARCHIVE" ]; then
  echo "ERROR: no existe el archive: $ARCHIVE" >&2
  exit 2
fi

if [ "$DEST_DB" = "$SRC_DB" ] && [ "${ALLOW_PROD_RESTORE:-}" != "YES_I_KNOW" ]; then
  echo "ABORTADO: la base destino ('$DEST_DB') es la base VIVA." >&2
  echo "Usa una base desechable y luego un merge explícito, o exporta" >&2
  echo "ALLOW_PROD_RESTORE=YES_I_KNOW si de verdad quieres escribir en producción." >&2
  exit 3
fi

echo "[db-restore] archive=$ARCHIVE"
echo "[db-restore] remapeo: ${SRC_DB}.* -> ${DEST_DB}.*  (ningún namespace puede llegar a ${SRC_DB})"
[ -n "$NS_FILTER" ] && echo "[db-restore] filtro best-effort: ${SRC_DB}.${NS_FILTER}"
if [ -f "$ARCHIVE.manifest" ]; then
  echo "[db-restore] --- manifiesto del respaldo ---"
  sed 's/^/[db-restore]   /' "$ARCHIVE.manifest"
fi

ARGS=(
  --uri="$URI"
  --archive="$ARCHIVE"
  --gzip
  --noIndexRestore
  --nsFrom="${SRC_DB}.*"
  --nsTo="${DEST_DB}.*"
)
# Best-effort: si mongorestore lo ignora, el remapeo total sigue protegiendo prod.
[ -n "$NS_FILTER" ] && ARGS+=( --nsInclude="${SRC_DB}.${NS_FILTER}" )

mongorestore "${ARGS[@]}"

echo "[db-restore] OK -> ${DEST_DB}.*"
