#!/usr/bin/env node
/**
 * run-tests — el único punto de entrada para ejecutar la suite.
 * ============================================================================
 * Los tests son scripts sueltos (`src/tests/** /*.test.ts`, cada uno con su
 * propio `assert` y `process.exit`). Hasta ahora nada los ejecutaba: ni un
 * `npm test`, ni el workflow de deploy — un test roto solo se descubría si
 * alguien lo lanzaba a mano. Este runner los descubre, los corre uno a uno
 * (secuencial a propósito: la VPS tiene poca RAM y cada ts-node pesa ~150MB) y
 * devuelve un código de salida agregado, que es lo que permite ponerlo como
 * compuerta del deploy.
 *
 * Unitarios vs integración
 * ------------------------
 * Un test es de INTEGRACIÓN si toca Mongo o Redis (se detecta por el código:
 * connectTestDb / mongoose.connect / getRedisConnection / new IORedis). El
 * runner de GitHub Actions no tiene ninguno de los dos, así que por defecto
 * solo corren los unitarios; `--all` incluye los de integración (para la VPS).
 *
 * Éxito = exit code 0 dentro del timeout. Un test que termina sus asserts pero
 * deja el event loop vivo (una conexión, un setInterval) NO termina y se cuenta
 * como TIMEOUT: es un defecto del test (le falta `process.exit(0)`), no del
 * runner, y así se hace visible en vez de colgar el pipeline en silencio.
 *
 * Uso:
 *   node scripts/run-tests.js                 # unitarios
 *   node scripts/run-tests.js --all           # unitarios + integración
 *   node scripts/run-tests.js --filter Moon   # solo los que contengan "Moon"
 *   node scripts/run-tests.js --timeout 90    # segundos por test (default 120)
 *   node scripts/run-tests.js --list          # solo listar la clasificación
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TESTS_DIR = path.join(ROOT, 'src', 'tests');
const TS_NODE = path.join(ROOT, 'node_modules', '.bin', 'ts-node');
const INTEGRATION_RE = /connectTestDb|mongoose\.connect|getRedisConnection|new IORedis/;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : def;
};
const includeIntegration = flag('--all');
const listOnly = flag('--list');
const filter = opt('--filter', '');
const timeoutMs = Math.max(5, parseInt(opt('--timeout', '120'), 10) || 120) * 1000;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.isFile() && entry.name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

function classify(file) {
  const src = fs.readFileSync(file, 'utf8');
  return INTEGRATION_RE.test(src) ? 'integration' : 'unit';
}

function rel(file) {
  return path.relative(ROOT, file);
}

/**
 * Cómo invocar ts-node, resuelto una vez:
 *  1. El entry del paquete vía `node` (`ts-node/dist/bin.js`): no depende del
 *     symlink `node_modules/.bin/ts-node`, que en la VPS desaparece cuando el
 *     deploy instala con `--omit=dev` aunque el paquete siga en disco.
 *  2. El symlink `.bin` (runner de CI con `npm install` completo).
 *  3. `npx --yes -p ts-node -p typescript ts-node` como último recurso
 *     (descarga a la caché de npx).
 */
function resolveTsNode() {
  try {
    const bin = require.resolve('ts-node/dist/bin.js', { paths: [ROOT] });
    return { cmd: process.execPath, prefix: [bin], how: `node ${path.relative(ROOT, bin)}` };
  } catch (_) { /* not installed as a package */ }
  if (fs.existsSync(TS_NODE)) return { cmd: TS_NODE, prefix: [], how: path.relative(ROOT, TS_NODE) };
  return { cmd: 'npx', prefix: ['--yes', '-p', 'ts-node', '-p', 'typescript', 'ts-node'], how: 'npx ts-node (descarga)' };
}
const TS_NODE_CMD = resolveTsNode();

function runOne(file) {
  const started = Date.now();
  const res = spawnSync(TS_NODE_CMD.cmd, [...TS_NODE_CMD.prefix, '--transpile-only', file], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test' },
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - started;
  const timedOut = res.error && res.error.code === 'ETIMEDOUT';
  const status = timedOut ? 'TIMEOUT' : res.status === 0 ? 'PASS' : 'FAIL';
  // Un fallo del propio spawn (ENOBUFS por maxBuffer, ENOENT, señal) llega con
  // status=null: se anota en la salida para que no parezca un assert fallido.
  const spawnNote = !timedOut && res.status === null
    ? `\n[runner] el proceso no devolvió exit code (error=${res.error?.code || 'n/a'}, signal=${res.signal || 'n/a'})`
    : '';
  return { status, elapsedMs, stdout: res.stdout || '', stderr: (res.stderr || '') + spawnNote, code: res.status, signal: res.signal };
}

function main() {
  console.log(`ℹ︎  ts-node: ${TS_NODE_CMD.how}`);

  const all = walk(TESTS_DIR).sort();
  const selected = all
    .map((file) => ({ file, kind: classify(file) }))
    .filter((t) => includeIntegration || t.kind === 'unit')
    .filter((t) => !filter || rel(t.file).toLowerCase().includes(filter.toLowerCase()));

  const skipped = all.length - selected.length;
  console.log(`🧪 ${selected.length} test file(s) seleccionados (${skipped} omitidos${includeIntegration ? '' : '; integración excluida, usa --all'}), timeout ${timeoutMs / 1000}s/test\n`);

  if (listOnly) {
    for (const t of all) console.log(`${classify(t).padEnd(11)} ${rel(t)}`);
    return;
  }

  const results = [];
  for (const t of selected) {
    process.stdout.write(`▶ ${rel(t.file)} … `);
    const r = runOne(t.file);
    results.push({ ...t, ...r });
    const secs = (r.elapsedMs / 1000).toFixed(1);
    const icon = r.status === 'PASS' ? '✅' : r.status === 'TIMEOUT' ? '⏱️ ' : '❌';
    console.log(`${icon} ${r.status} (${secs}s)`);
    if (r.status !== 'PASS') {
      const tail = (r.stdout + '\n' + r.stderr).trim().split('\n').slice(-25).join('\n');
      console.log('  ┌─ salida (últimas líneas) ──────────────────────────');
      console.log(tail.replace(/^/gm, '  │ '));
      console.log('  └────────────────────────────────────────────────────');
    }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL');
  const timedOut = results.filter((r) => r.status === 'TIMEOUT');
  const total = results.reduce((s, r) => s + r.elapsedMs, 0);

  console.log(`\n═══ Resumen: ${passed}/${results.length} PASS, ${failed.length} FAIL, ${timedOut.length} TIMEOUT — ${(total / 1000).toFixed(1)}s ═══`);
  for (const r of [...failed, ...timedOut]) console.log(`   ${r.status.padEnd(7)} ${rel(r.file)}`);

  process.exit(failed.length + timedOut.length > 0 ? 1 : 0);
}

main();
