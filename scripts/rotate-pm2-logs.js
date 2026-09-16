#!/usr/bin/env node
/**
 * Rotación de los logs de PM2 (gzip + truncado), con retención explícita.
 *
 * POR QUÉ EXISTE
 * --------------
 * Los logs de PM2 crecen sin límite: no hay `pm2-logrotate` instalado y el
 * paquete `logrotate` NO está en este servidor (hay configs en /etc/logrotate.d
 * que nadie lee, porque el binario no existe). Sin algo que los acote, los logs
 * crecen para siempre y los de error se vuelven imposibles de inspeccionar.
 *
 * POR QUÉ TRUNCAR ES SEGURO AQUÍ
 * ------------------------------
 * PM2 abre los logs en modo append (O_APPEND): cada escritura va al final del
 * archivo, así que truncarlo no deja huecos ni posiciones inválidas para el
 * proceso que sigue escribiendo. Es la misma semántica que el `copytruncate` de
 * logrotate, con su misma y pequeña concesión: lo que se escriba entre la
 * lectura y el truncado se pierde. Para estos logs es irrelevante, y se paga a
 * cambio de no reiniciar ni recargar nada.
 *
 * NUNCA SE PIERDE UN LOG: el archivo original solo se trunca DESPUÉS de escribir
 * el `.gz` y de comprobar que descomprimirlo devuelve exactamente los mismos
 * bytes leídos. Si algo falla, se aborta ese archivo sin tocarlo.
 *
 * RETENCIÓN
 * ---------
 * Por defecto 7 días, muy por encima de las 48h que dura la ventana de edición
 * de Telegram: `scripts/backfill-free-message-ids.js` reconstruye los ids del
 * canal free desde estos logs, y ahora también lee los rotados (.gz incluidos),
 * así que rotar no le quita fuentes. Solo borra los `.gz` que produce este mismo
 * script (`<log>.log-AAAAMMDD-HHMMSS.gz`): cualquier otro archivo del directorio
 * se respeta.
 *
 * USO
 * ---
 *   node scripts/rotate-pm2-logs.js                       # dry-run (no toca nada)
 *   node scripts/rotate-pm2-logs.js --apply               # rota y aplica retención
 *   node scripts/rotate-pm2-logs.js --max-size=10M --retain-days=7
 *   node scripts/rotate-pm2-logs.js --dir=<ruta>          # otro directorio
 *   node scripts/rotate-pm2-logs.js --force               # rota aunque no llegue al tope
 *
 * Timestamps en UTC, como el resto del sistema.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DEFAULT_DIR = '/home/admin/.pm2/logs';
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_RETAIN_DAYS = 7;

/** Nombre de archivo que produce este script; es también su filtro de borrado. */
const ARCHIVE_RE = /\.log-\d{8}-\d{6}(?:-\d+)?\.gz$/;

const SIZE_UNITS = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

/** '10M' / '512K' / '1048576' → bytes. Lanza si no se entiende. */
function parseBytes(value) {
  if (typeof value === 'number') return value;
  const m = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*([BbKkMmGg])?[Bb]?$/);
  if (!m) throw new Error(`tamaño inválido: ${value}`);
  const unit = (m[2] || 'B').toUpperCase();
  return Math.round(Number(m[1]) * SIZE_UNITS[unit]);
}

/** Marca de tiempo UTC `AAAAMMDD-HHMMSS`, la que llevan los archivos rotados. */
function timestampUTC(date) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  );
}

function archiveNameFor(logFileName, date) {
  // Estilo `dateext` de logrotate: nombre original + marca de tiempo, sin
  // duplicar la extensión (`pulse-fomo-out.log-20260916-180000.gz`).
  return `${logFileName}-${timestampUTC(date)}.gz`;
}

/** ¿Este `.gz` lo produjo este script? (solo esos se borran por retención) */
function isOurArchive(fileName) {
  return ARCHIVE_RE.test(fileName);
}

/**
 * Primer nombre de archivo libre para el archivo rotado: dos rotados en el mismo
 * segundo no pueden pisarse.
 */
function uniqueArchivePath(dir, archiveName) {
  let candidate = path.join(dir, archiveName);
  let i = 0;
  while (fs.existsSync(candidate)) {
    i += 1;
    candidate = path.join(dir, archiveName.replace(/\.gz$/, `-${i}.gz`));
  }
  return candidate;
}

/** Candidatos a rotar: `*.log` no vacíos que llegaron al tope (o `force`). */
function selectRotations(entries, { maxBytes, force = false }) {
  return entries.filter((e) => {
    if (!e.name.endsWith('.log')) return false;
    if (e.size === 0) return false; // notifempty
    return force || e.size >= maxBytes;
  });
}

/** Archivos propios ya vencidos según la retención. */
function selectExpired(entries, { retainMs, nowMs }) {
  return entries.filter(
    (e) => isOurArchive(e.name) && nowMs - e.mtimeMs > retainMs
  );
}

function listDir(dir) {
  return fs
    .readdirSync(dir)
    .map((name) => {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      return { name, path: full, size: st.size, mtimeMs: st.mtimeMs, isFile: st.isFile() };
    })
    .filter((e) => e.isFile);
}

function fmtBytes(n) {
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}

/**
 * Rota un log: lee → comprime → escribe el `.gz` → verifica → recién entonces
 * trunca. Devuelve el resultado sin lanzar: un archivo que no se puede rotar no
 * debe impedir rotar los demás.
 */
function rotateFile(entry, { apply }) {
  try {
    const original = fs.readFileSync(entry.path);
    const gz = zlib.gzipSync(original, { level: 9 });
    const archivePath = uniqueArchivePath(path.dirname(entry.path), archiveNameFor(entry.name, new Date()));

    if (!apply) {
      return { rotated: true, dryRun: true, entry, archivePath };
    }

    fs.writeFileSync(archivePath, gz, { mode: 0o644 });
    // Verificación: si el archivo comprimido no devuelve EXACTAMENTE los bytes
    // leídos, no se trunca nada. Un log intacto vale más que un archivo rotado.
    const restored = zlib.gunzipSync(fs.readFileSync(archivePath));
    if (restored.length !== original.length || !restored.equals(original)) {
      fs.unlinkSync(archivePath);
      return { rotated: false, entry, error: 'la verificación del archivo comprimido no coincide' };
    }
    fs.truncateSync(entry.path, 0);
    return { rotated: true, dryRun: false, entry, archivePath, archiveBytes: gz.length };
  } catch (err) {
    return { rotated: false, entry, error: err.message };
  }
}

/** Recorre el directorio y aplica rotación + retención. Devuelve un informe. */
function rotateAll({ dir, maxBytes, retainMs, apply, force = false, now = Date.now() }) {
  if (!fs.existsSync(dir)) throw new Error(`no existe el directorio: ${dir}`);
  const entries = listDir(dir);

  const toRotate = selectRotations(entries, { maxBytes, force });
  const rotations = toRotate.map((e) => rotateFile(e, { apply }));

  // La retención se evalúa sobre el estado ya rotado (el `.gz` recién creado es
  // nuevo, así que nunca cae en la expiración).
  const after = apply ? listDir(dir) : entries;
  const expired = selectExpired(after, { retainMs, nowMs: now });
  const deleted = [];
  for (const e of expired) {
    if (!apply) {
      deleted.push({ name: e.name, size: e.size, mtimeMs: e.mtimeMs, dryRun: true });
      continue;
    }
    try {
      fs.unlinkSync(e.path);
      deleted.push({ name: e.name, size: e.size, mtimeMs: e.mtimeMs });
    } catch (err) {
      deleted.push({ name: e.name, error: err.message });
    }
  }

  return { dir, applied: apply, rotations, deleted, scanned: entries.length };
}

function parseArgs(argv) {
  const args = {
    apply: false,
    dir: DEFAULT_DIR,
    maxBytes: DEFAULT_MAX_BYTES,
    retainDays: DEFAULT_RETAIN_DAYS,
    force: false,
  };
  for (const a of argv) {
    if (a === '--apply') args.apply = true;
    else if (a === '--force') args.force = true;
    else if (a.startsWith('--dir=')) args.dir = a.slice('--dir='.length);
    else if (a.startsWith('--max-size=')) args.maxBytes = parseBytes(a.slice('--max-size='.length));
    else if (a.startsWith('--retain-days=')) args.retainDays = Number(a.slice('--retain-days='.length));
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`argumento desconocido: ${a}`);
  }
  if (!Number.isFinite(args.retainDays) || args.retainDays <= 0) {
    throw new Error(`--retain-days inválido: ${args.retainDays}`);
  }
  return args;
}

function ageDays(mtimeMs, now = Date.now()) {
  return ((now - mtimeMs) / 86400000).toFixed(1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('uso: node scripts/rotate-pm2-logs.js [--apply] [--dir=<ruta>] [--max-size=10M] [--retain-days=7] [--force]');
    return 0;
  }

  const report = rotateAll({
    dir: args.dir,
    maxBytes: args.maxBytes,
    retainMs: args.retainDays * 86400000,
    apply: args.apply,
    force: args.force,
  });

  console.log(`directorio: ${report.dir}`);
  console.log(`archivos:   ${report.scanned} revisados`);
  console.log(`tope:       ${fmtBytes(args.maxBytes)} · retención: ${args.retainDays}d`);
  console.log(`modo:       ${report.applied ? 'APPLY (rota y borra)' : 'DRY-RUN (no toca nada)'}`);
  console.log('');

  let errors = 0;
  for (const r of report.rotations) {
    const size = fmtBytes(r.entry.size);
    if (r.error) {
      errors++;
      console.log(`❌ ${r.entry.name}  (${size})  error: ${r.error}`);
    } else if (r.dryRun) {
      console.log(`WOULD ROTATE  ${r.entry.name}  (${size}) → ${path.basename(r.archivePath)}`);
    } else {
      console.log(
        `ROTATED       ${r.entry.name}  (${size} → ${fmtBytes(r.archiveBytes)}) → ${path.basename(r.archivePath)}`
      );
    }
  }
  if (report.rotations.length === 0) console.log('(ningún log llegó al tope)');

  if (report.deleted.length > 0) {
    console.log('');
    for (const d of report.deleted) {
      const action = d.dryRun ? 'WOULD DELETE' : 'DELETED';
      console.log(
        d.error
          ? `❌ ${d.name}  error al borrar: ${d.error}`
          : `${action}    ${d.name}  (${fmtBytes(d.size)}, ${ageDays(d.mtimeMs)}d)`
      );
      if (d.error) errors++;
    }
  }

  console.log('');
  console.log(
    report.applied
      ? `✅ ${report.rotations.filter((r) => r.rotated).length} rotados · ${report.deleted.filter((d) => !d.error).length} borrados`
      : `(dry-run) rotaría ${report.rotations.length} · borraría ${report.deleted.length}. Usa --apply para aplicarlo.`
  );
  return errors > 0 ? 1 : 0;
}

module.exports = {
  parseBytes,
  timestampUTC,
  archiveNameFor,
  isOurArchive,
  uniqueArchivePath,
  selectRotations,
  selectExpired,
  rotateFile,
  rotateAll,
  DEFAULT_MAX_BYTES,
  DEFAULT_RETAIN_DAYS,
  ARCHIVE_RE,
};

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('❌ rotación falló:', err.message);
      process.exit(1);
    });
}
