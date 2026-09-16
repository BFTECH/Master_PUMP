#!/usr/bin/env node
/**
 * Backfill de los ids del canal FREE (`pulse:fomo:free_msg:<mint>`).
 *
 * POR QUÉ EXISTE
 * --------------
 * El id del mensaje publicado en el canal free vive en Redis desde el 16-sep.
 * Antes vivía solo en memoria, así que todo lo publicado ANTES de ese cambio
 * tiene el id en ninguna parte menos en un sitio: el log de `pulse-fomo`, donde
 * cada envío deja la traza completa
 *
 *   [2026-09-16 08:53:00.260] info: [FOMO_ALERT] Sent alert to FREE channel
 *     -1004268165431 for 4ibpLuuz<...>9FK9 [MOON_TOKEN] (msgId: 258)
 *
 * El Bot API no expone el historial del canal (no hay `getChatHistory`), así que
 * este log es la ÚNICA fuente posible. Sembrar esas claves evita que esos tokens
 * se dupliquen en el canal cuando un buyer nuevo los reactive: en vez de publicar
 * un segundo mensaje, el aviso edita el que ya está publicado.
 *
 * REGLAS
 * ------
 *   - Por mint se conserva el ÚLTIMO envío del log: es el mensaje vigente, el que
 *     recibiría la siguiente actualización.
 *   - El TTL se calcula desde la marca de tiempo real de cada envío
 *     (48h − antigüedad), y las entradas ya caducadas se descartan: un id más
 *     viejo que la ventana de edición de Telegram no puede actualizar nada.
 *   - Se escribe con `SET ... NX`: NUNCA pisa una clave existente. La clave viva
 *     la escribió el proceso al enviar el mensaje, así que es más autoritativa que
 *     cualquier reconstrucción del log. Eso hace el script idempotente.
 *
 * ARCHIVOS ROTADOS
 * ----------------
 * NO depende de que el log esté sin rotar: junto al log base se leen también sus
 * rotaciones, comprimidas o no, en cualquiera de los dos esquemas de nombres:
 *
 *   logrotate           pulse-fomo-out.log.1 · pulse-fomo-out.log.2.gz
 *   pm2-logrotate       pulse-fomo-out__2026-09-16_00-00-00.log.gz
 *
 * Los `.gz` se descomprimen al vuelo. Como el plan se arma por marca de tiempo
 * (no por orden de lectura), mezclar archivos no altera qué envío es el último
 * de cada mint. `--single` restringe la lectura al archivo indicado.
 *
 * USO
 * ---
 *   node scripts/backfill-free-message-ids.js                  # dry-run (no escribe)
 *   node scripts/backfill-free-message-ids.js --apply          # escribe en Redis
 *   node scripts/backfill-free-message-ids.js --log=<ruta>     # otro log base
 *   node scripts/backfill-free-message-ids.js --single         # no buscar rotados
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DEFAULT_LOG = '/home/admin/.pm2/logs/pulse-fomo-out.log';
const ENV_FILE = process.env.ENV_FILE || path.join(__dirname, '..', '.env');
const KEY_PREFIX = 'pulse:fomo:free_msg:';
/** Ventana de edición de Telegram: más allá, un id guardado ya no sirve. */
const TTL_SEC = 48 * 60 * 60;
/** Margen mínimo para no escribir claves que expiran al instante. */
const MIN_TTL_SEC = 60;

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const SEND_RE = /\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\.(\d{3})\][^\n]*?Sent alert to FREE channel (-?\d+) for ([A-Za-z0-9]+) \[[A-Z_]+\] \(msgId: (\d+)\)/;

/**
 * Extrae los envíos del canal free del texto de un log de PM2.
 * Los timestamps del log están en UTC (igual que `new Date().toISOString()`).
 */
function parseFreeSends(text) {
  const out = [];
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(ANSI_RE, '');
    const m = line.match(SEND_RE);
    if (!m) continue;
    const sentAtMs = Date.parse(`${m[1].replace(' ', 'T')}.${m[2]}Z`);
    if (!Number.isFinite(sentAtMs)) continue;
    out.push({
      mint: m[4],
      messageId: Number(m[5]),
      chatId: m[3],
      sentAtMs,
    });
  }
  return out;
}

/**
 * Reduce los envíos a un plan de siembra: un mint por entrada (el último envío),
 * con el TTL que le queda, y las entradas ya caducadas contadas aparte.
 * Puro: sin Redis y sin reloj implícito, para poder probarlo.
 */
function planBackfill(sends, nowMs, ttlSec = TTL_SEC) {
  const lastByMint = new Map();
  for (const s of sends) {
    const prev = lastByMint.get(s.mint);
    if (!prev || s.sentAtMs >= prev.sentAtMs) lastByMint.set(s.mint, s);
  }

  const entries = [];
  const expired = [];
  for (const s of lastByMint.values()) {
    const ageSec = Math.floor((nowMs - s.sentAtMs) / 1000);
    const ttl = ttlSec - ageSec;
    const entry = { ...s, ageSec, ttlSec: ttl };
    if (ttl < MIN_TTL_SEC) expired.push(entry);
    else entries.push(entry);
  }

  entries.sort((a, b) => b.sentAtMs - a.sentAtMs);
  return { entries, expired, distinctMints: lastByMint.size };
}

/** ¿El archivo está comprimido? */
function isGzipPath(filePath) {
  return String(filePath).endsWith('.gz');
}

/** Texto de un log, descomprimiendo si hace falta. */
function decodeLogBuffer(buf, filePath) {
  return isGzipPath(filePath) ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
}

/**
 * Todos los archivos a leer: el log base más sus rotaciones vecinas.
 *
 * La búsqueda se hace por el nombre base sin extensión (`pulse-fomo-out`), que
 * es el prefijo común de los dos esquemas de rotación. Nunca se cuela otro log
 * del mismo directorio: `pulse-fomo-error.log` no empieza por `pulse-fomo-out`.
 */
function discoverLogSources(logPath, single = false) {
  const sources = [logPath];
  if (single) return sources;

  const dir = path.dirname(logPath);
  const stem = path.basename(logPath).replace(/\.log$/, '');
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch (_) {
    return sources;
  }
  for (const name of entries.sort()) {
    if (name === path.basename(logPath)) continue;
    if (!name.startsWith(stem)) continue;
    const full = path.join(dir, name);
    try {
      if (!fs.statSync(full).isFile()) continue;
    } catch (_) {
      continue;
    }
    sources.push(full);
  }
  return sources;
}

/**
 * Lee todas las fuentes y devuelve su texto, saltando las ilegibles.
 * Una rotación corrupta o a medio escribir no debe tumbar el backfill: el resto
 * de las fuentes sigue siendo válido.
 */
function readLogSources(logPath, single = false) {
  const out = [];
  for (const filePath of discoverLogSources(logPath, single)) {
    try {
      out.push({ path: filePath, text: decodeLogBuffer(fs.readFileSync(filePath), filePath) });
    } catch (err) {
      console.warn(`⚠️  no se pudo leer ${filePath}: ${err.message}`);
    }
  }
  return out;
}

function loadEnvValue(key) {
  try {
    const content = fs.readFileSync(ENV_FILE, 'utf8');
    for (const line of content.split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && m[1] === key) return m[2].replace(/^["']|["']$/g, '');
    }
  } catch (_) {
    /* sin .env: se usará el default */
  }
  return undefined;
}

function fmtAge(ageSec) {
  if (ageSec < 3600) return `${Math.round(ageSec / 60)}m`;
  if (ageSec < 86400) return `${(ageSec / 3600).toFixed(1)}h`;
  return `${(ageSec / 86400).toFixed(1)}d`;
}

function fmtTtl(ttlSec) {
  return `${(ttlSec / 3600).toFixed(1)}h`;
}

function parseArgs(argv) {
  const args = { apply: false, log: DEFAULT_LOG, single: false };
  for (const a of argv) {
    if (a === '--apply') args.apply = true;
    else if (a === '--single') args.single = true;
    else if (a.startsWith('--log=')) args.log = a.slice('--log='.length);
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`argumento desconocido: ${a}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log('uso: node scripts/backfill-free-message-ids.js [--apply] [--log=<ruta>] [--single]');
    return 0;
  }

  if (!fs.existsSync(args.log)) {
    console.error(`❌ no existe el log: ${args.log}`);
    return 1;
  }

  const sources = readLogSources(args.log, args.single);
  const sends = sources.flatMap((s) => parseFreeSends(s.text));
  const now = Date.now();
  const { entries, expired, distinctMints } = planBackfill(sends, now);

  console.log(`log base:       ${args.log}`);
  console.log(`fuentes leídas: ${sources.length}${sources.length > 1 ? ' (incluye rotados)' : ''}`);
  for (const s of sources) console.log(`  · ${s.path}`);
  console.log(`líneas de envío: ${sends.length}`);
  console.log(`mints distintos: ${distinctMints}`);
  console.log(`candidatos:      ${entries.length}  (caducados, descartados: ${expired.length})`);
  console.log(`modo:            ${args.apply ? 'APPLY (escribe en Redis)' : 'DRY-RUN (no escribe)'}`);
  console.log('');

  let redis = null;
  if (args.apply) {
    const IORedis = require('ioredis');
    const url = loadEnvValue('REDIS_URL') || 'redis://127.0.0.1:6379';
    redis = new IORedis(url, { maxRetriesPerRequest: 2 });
  }

  let written = 0;
  let kept = 0;
  let failed = 0;

  for (const e of entries) {
    const key = `${KEY_PREFIX}${e.mint}`;
    const label = `${e.mint.slice(0, 8)}…${e.mint.slice(-4)}`;
    let action = 'WOULD SET';
    if (redis) {
      try {
        // NX: la clave viva (escrita al enviar) nunca se pisa.
        const res = await redis.set(key, String(e.messageId), 'EX', e.ttlSec, 'NX');
        if (res === 'OK') {
          written++;
          action = 'SET';
        } else {
          kept++;
          action = 'KEEP (ya existía)';
        }
      } catch (err) {
        failed++;
        action = `ERROR ${err.message}`;
      }
    }
    console.log(
      `${action.padEnd(18)} ${label}  msgId=${String(e.messageId).padEnd(6)} ` +
        `antigüedad=${fmtAge(e.ageSec).padEnd(6)} ttl=${fmtTtl(e.ttlSec)}`
    );
  }

  console.log('');
  if (redis) {
    console.log(`✅ ${written} sembradas · ${kept} conservadas (ya existían) · ${failed} con error`);
    await redis.quit();
  } else {
    console.log(`(dry-run) se sembrarían ${entries.length} claves. Ejecuta con --apply para aplicarlo.`);
  }
  return failed > 0 ? 1 : 0;
}

module.exports = {
  parseFreeSends,
  planBackfill,
  discoverLogSources,
  decodeLogBuffer,
  readLogSources,
  isGzipPath,
  TTL_SEC,
  KEY_PREFIX,
  MIN_TTL_SEC,
};

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('❌ backfill falló:', err.message);
      process.exit(1);
    });
}
