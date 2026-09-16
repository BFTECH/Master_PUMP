#!/usr/bin/env bash
# ─── Arranque del barrido diario de identidades ──────────────────────────────
# Igual que scripts/fomo-scraper-run.sh: Chromium headless deja core dumps de
# ~60MB si el kernel tiene core_pattern relativo, así que se hereda ulimit -c 0.
# PM2 lo lanza con `interpreter: '/bin/bash'` y `cron_restart`; el job termina
# solo y PM2 lo vuelve a arrancar en la siguiente marca del cron.
set -u

ulimit -c 0 2>/dev/null || true

cd "$(dirname "$0")/.." || exit 1

# --apply: escribe en el índice (identidades + work set). Sin él sería un
# dry-run, que no es lo que se quiere en un cron.
exec node --max-old-space-size=256 scripts/fomo-identity-sweep.js --apply "$@"
