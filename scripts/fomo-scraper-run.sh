#!/usr/bin/env bash
# ─── Arranque del scraper con volcados de memoria desactivados ───────────────
# Chromium headless se cae de vez en cuando (renderer crashed / detached frame).
# El kernel de este servidor tiene kernel.core_pattern = "core" (ruta relativa),
# así que cada crash dejaba un volcado de ~60MB en el directorio del proyecto
# (los core.204290 / core.276539 que borramos). Con `ulimit -c 0` el límite lo
# heredan también los procesos hijo de Chromium, así que no se genera ninguno.
#
# PM2 lanza este wrapper con `interpreter: '/bin/bash'`; los node_args que antes
# iban en el ecosystem (--max-old-space-size=128) se pasan aquí abajo.
set -u

ulimit -c 0 2>/dev/null || true

# Mismo cwd que cuando PM2 ejecutaba el .js directamente (el scraper resuelve
# sus archivos con __dirname, pero los core dumps caían en el cwd).
cd "$(dirname "$0")/.." || exit 1

exec node --max-old-space-size=128 scripts/fomo-headless-scraper.js "$@"
