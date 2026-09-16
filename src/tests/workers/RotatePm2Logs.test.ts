import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

/**
 * Tests de la rotación de logs de PM2 (scripts/rotate-pm2-logs.js).
 *
 * Lo que hay que blindar aquí no es el gzip, es lo que puede costar datos:
 *   - el original se trunca SOLO después de verificar el `.gz` (si el `.gz`
 *     quedara mal, el log se perdería para siempre);
 *   - la retención borra únicamente los archivos que produce este script, nunca
 *     otros `.gz` del directorio;
 *   - un archivo por debajo del tope o vacío no se toca.
 *
 * El caso end-to-end corre contra un directorio temporal real, y además comprueba
 * que el backfill de ids del canal free sigue leyendo los rotados (los dos
 * scripts tienen que encajar: para eso se le añadió la lectura de `.gz`).
 *
 * Se carga por ruta calculada porque `scripts/` queda fuera de `rootDir` (./src).
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const rotate = require(path.join(process.cwd(), 'scripts', 'rotate-pm2-logs.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const backfill = require(path.join(process.cwd(), 'scripts', 'backfill-free-message-ids.js'));

const {
  parseBytes,
  archiveNameFor,
  isOurArchive,
  selectRotations,
  selectExpired,
  rotateAll,
} = rotate;
const { discoverLogSources, decodeLogBuffer } = backfill;

const DAY = 86400000;

async function runTests() {
  console.log('🧪 Starting RotatePm2Logs Tests...');
  let failures = 0;
  const check = (name: string, fn: () => void) => {
    try {
      fn();
      console.log(`✅ ${name}`);
    } catch (err: any) {
      failures++;
      console.error(`❌ ${name}\n   ${err.message}`);
    }
  };

  // ── Contrato de tamaños y nombres ──────────────────────────────────────────
  check('parsea tamaños con unidad y en bytes', () => {
    assert.strictEqual(parseBytes('10M'), 10 * 1024 * 1024);
    assert.strictEqual(parseBytes('512K'), 512 * 1024);
    assert.strictEqual(parseBytes('1G'), 1024 ** 3);
    assert.strictEqual(parseBytes('2048'), 2048);
    assert.strictEqual(parseBytes('10MB'), 10 * 1024 * 1024);
    assert.throws(() => parseBytes('grande'), /inválido/);
  });

  check('solo reconoce como propios los .gz que produce', () => {
    const name = archiveNameFor('pulse-fomo-out.log', new Date('2026-09-16T18:00:00Z'));
    assert.strictEqual(name, 'pulse-fomo-out.log-20260916-180000.gz', 'nombre con marca de tiempo UTC');
    assert.strictEqual(isOurArchive(name), true);
    assert.strictEqual(isOurArchive('pulse-fomo-out.log-20260916-180000-1.gz'), true, 'variante única');
    assert.strictEqual(isOurArchive('backup-manual.gz'), false, 'un .gz ajeno no es nuestro');
  });

  check('selecciona para rotar solo lo que llegó al tope y no está vacío', () => {
    const entries = [
      { name: 'big.log', size: 2048 },
      { name: 'small.log', size: 10 },
      { name: 'empty.log', size: 0 },
      { name: 'not-alog.txt', size: 9999 },
    ];
    const picked = selectRotations(entries, { maxBytes: 1024 }).map((e: any) => e.name);
    assert.deepStrictEqual(picked, ['big.log'], 'ni el pequeño, ni el vacío, ni el que no es .log');
    assert.deepStrictEqual(
      selectRotations(entries, { maxBytes: 1024, force: true }).map((e: any) => e.name),
      ['big.log', 'small.log'],
      '--force ignora el tope, pero sigue saltando los vacíos y los que no son .log'
    );
  });

  check('la retención solo mira archivos propios y vencidos', () => {
    const now = Date.now();
    const entries = [
      { name: 'app.log-20260901-000000.gz', mtimeMs: now - 10 * DAY, size: 1 },
      { name: 'app.log-20260915-000000.gz', mtimeMs: now - 1 * DAY, size: 1 },
      { name: 'ajeno.gz', mtimeMs: now - 10 * DAY, size: 1 },
    ];
    const expired = selectExpired(entries, { retainMs: 7 * DAY, nowMs: now }).map((e: any) => e.name);
    assert.deepStrictEqual(expired, ['app.log-20260901-000000.gz'], 'lo ajeno y lo reciente se respetan');
  });

  // ── End-to-end contra un directorio temporal real ─────────────────────────
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-pm2-logs-'));
  const logPath = path.join(tmpDir, 'app-out.log');
  const content = 'x'.repeat(4096);
  const oldArchive = path.join(tmpDir, 'viejo.log-20260901-000000.gz');
  const foreignArchive = path.join(tmpDir, 'respaldo-manual.gz');
  const maxBytes = 1024;

  try {
    fs.writeFileSync(logPath, content);
    fs.writeFileSync(path.join(tmpDir, 'small.log'), 'y'.repeat(100));
    fs.writeFileSync(path.join(tmpDir, 'empty.log'), '');
    fs.writeFileSync(oldArchive, zlib.gzipSync(Buffer.from('viejo')));
    fs.writeFileSync(foreignArchive, zlib.gzipSync(Buffer.from('ajeno')));
    fs.utimesSync(oldArchive, new Date(Date.now() - 10 * DAY), new Date(Date.now() - 10 * DAY));
    fs.utimesSync(foreignArchive, new Date(Date.now() - 10 * DAY), new Date(Date.now() - 10 * DAY));

    check('dry-run no toca absolutamente nada', () => {
      const report = rotateAll({ dir: tmpDir, maxBytes, retainMs: 7 * DAY, apply: false });
      assert.strictEqual(report.rotations.length, 1, 'detecta el log que sí llegó al tope');
      assert.strictEqual(report.deleted.length, 1, 'detecta el vencido');
      assert.strictEqual(fs.readFileSync(logPath, 'utf8').length, 4096, 'el log sigue intacto');
      assert.ok(fs.existsSync(oldArchive), 'no borra en dry-run');
    });

    let archivePath = '';
    check('rota: comprime, verifica y trunca el original', () => {
      const report = rotateAll({ dir: tmpDir, maxBytes, retainMs: 7 * DAY, apply: true, force: false });
      const rotated = report.rotations.filter((r: any) => r.rotated);
      assert.strictEqual(rotated.length, 1, 'solo el log grande');
      archivePath = rotated[0].archivePath;
      assert.ok(fs.existsSync(archivePath), 'el .gz existe');
      assert.strictEqual(
        zlib.gunzipSync(fs.readFileSync(archivePath)).toString('utf8'),
        content,
        'el contenido comprimido debe ser idéntico al original'
      );
      assert.strictEqual(fs.readFileSync(logPath, 'utf8').length, 0, 'el original queda vacío tras rotar');
      assert.strictEqual(
        fs.readFileSync(path.join(tmpDir, 'small.log'), 'utf8').length,
        100,
        'un log por debajo del tope no se toca'
      );
      assert.ok(fs.existsSync(path.join(tmpDir, 'empty.log')), 'un log vacío no se rota ni se borra');
    });

    check('la retención borra lo propio vencido y respeta lo ajeno', () => {
      assert.ok(!fs.existsSync(oldArchive), 'el archivo propio de 10 días se borra con retención de 7');
      assert.ok(fs.existsSync(foreignArchive), 'un .gz que no produjo el script NO se borra');
      assert.ok(fs.existsSync(archivePath), 'el archivo recién rotado no se borra');
    });

    check('el backfill sigue leyendo el log rotado (los dos scripts encajan)', () => {
      const sources = discoverLogSources(logPath).map((p: string) => path.basename(p));
      assert.ok(
        sources.includes(path.basename(archivePath)),
        'la rotación debe quedar descubierta por el backfill'
      );
      const text = decodeLogBuffer(fs.readFileSync(archivePath), archivePath);
      assert.strictEqual(text, content, 'y su contenido debe poder leerse');
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // ── La promesa central: NUNCA se pierde un log ────────────────────────────
  // Se inyectan los dos únicos fallos que podrían costar datos, y se comprueba
  // que el original queda intacto en ambos. Sin estos casos, el guard no está
  // probado: que el camino feliz funcione no dice nada de la red de seguridad.
  const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-pm2-logs-fail-'));
  const failLog = path.join(failDir, 'app-out.log');
  const originalWrite = fs.writeFileSync;
  const originalGzip = zlib.gzipSync;
  try {
    check('si no se puede escribir el .gz, NO se trunca el log', () => {
      fs.writeFileSync(failLog, content);
      (fs as any).writeFileSync = (p: any, ...rest: any[]) => {
        if (String(p).endsWith('.gz')) throw new Error('ENOSPC: no space left on device');
        return (originalWrite as any)(p, ...rest);
      };
      try {
        const report = rotateAll({ dir: failDir, maxBytes, retainMs: 7 * DAY, apply: true });
        assert.strictEqual(report.rotations[0].rotated, false, 'debe reportar el fallo');
        assert.ok(/ENOSPC/.test(report.rotations[0].error), 'el motivo real, no un genérico');
      } finally {
        (fs as any).writeFileSync = originalWrite;
      }
      assert.strictEqual(
        fs.readFileSync(failLog, 'utf8').length,
        content.length,
        'el log debe seguir completo: un archivo sin rotar vale más que un log perdido'
      );
      assert.ok(fs.existsSync(failLog), 'y seguir existiendo');
      fs.writeFileSync(failLog, '');
      fs.rmSync(failDir, { recursive: true, force: true });
      fs.mkdirSync(failDir, { recursive: true });
    });

    check('si el .gz no devuelve los mismos bytes, se descarta y NO se trunca', () => {
      fs.writeFileSync(failLog, content);
      (zlib as any).gzipSync = () => originalGzip(Buffer.from('contenido distinto'));
      try {
        const report = rotateAll({ dir: failDir, maxBytes, retainMs: 7 * DAY, apply: true });
        assert.strictEqual(report.rotations[0].rotated, false, 'la verificación debe rechazarlo');
        assert.ok(/verificación/.test(report.rotations[0].error), `motivo inesperado: ${report.rotations[0].error}`);
      } finally {
        (zlib as any).gzipSync = originalGzip;
      }
      assert.strictEqual(
        fs.readFileSync(failLog, 'utf8').length,
        content.length,
        'el log original debe quedar intacto'
      );
      const leftovers = fs.readdirSync(failDir).filter((n) => n.endsWith('.gz'));
      assert.deepStrictEqual(leftovers, [], 'el .gz defectuoso no debe quedar tirado en el directorio');
    });
  } finally {
    (fs as any).writeFileSync = originalWrite;
    (zlib as any).gzipSync = originalGzip;
    fs.rmSync(failDir, { recursive: true, force: true });
  }

  if (failures > 0) throw new Error(`${failures} caso(s) fallaron`);
  console.log('\n🎉 ALL RotatePm2Logs TESTS PASSED!');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
