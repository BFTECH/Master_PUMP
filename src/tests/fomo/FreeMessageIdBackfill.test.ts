import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

/**
 * Tests del backfill de ids del canal free (scripts/backfill-free-message-ids.js).
 *
 * El id de un mensaje del canal free se puede reconstruir SOLO desde el log de
 * pulse-fomo: el Bot API no expone el historial del canal, así que no hay forma
 * de releerlo de Telegram. El script se prueba aquí en sus dos piezas puras
 * (parseo y plan de siembra) — sin Redis y sin tocar el log real.
 *
 * Se carga por ruta calculada a propósito: `scripts/` está fuera de `rootDir`
 * (./src), y una importación estática rompería la compilación.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const backfill = require(path.join(process.cwd(), 'scripts', 'backfill-free-message-ids.js'));

const {
  parseFreeSends,
  planBackfill,
  discoverLogSources,
  decodeLogBuffer,
  readLogSources,
  TTL_SEC,
  KEY_PREFIX,
  MIN_TTL_SEC,
} = backfill;

const MINT_A = '4ibpLuuz5D7xQpgbkHqG419HFRkTW8JUDE5ASrCi9FK9';
const MINT_B = 'G6vJ6xnVL3QnJRHHZekZSfrh8aVW7nMeUrpghDGCz9zd';

const LOG = [
  // líneas reales del log de PM2, con su prefijo y con códigos ANSI (winston los emite)
  `19|pulse-f | [2026-09-16 08:53:00.260] info: [FOMO_ALERT] Sent alert to FREE channel -1004268165431 for ${MINT_A} [MOON_TOKEN] (msgId: 258)`,
  `19|pulse-f | [2026-09-16 09:06:26.826] \x1b[32minfo:\x1b[39m [FOMO_ALERT] Sent alert to FREE channel -1004268165431 for ${MINT_B} [MOON_TOKEN] (msgId: 259)`,
  // ruido que NO debe entrar
  `19|pulse-f | [2026-09-16 09:07:00.000] info: [FOMO_ALERT] Updated Canonical Signal for ${MINT_A}`,
  `19|pulse-f | [2026-09-16 09:08:00.000] info: [FOMO_ALERT] Sent alert to FREE channel -1004268165431 for ${MINT_A} (msgId: 260)`,
  `19|pulse-f | [2026-09-16 10:15:00.000] info: [FOMO_ALERT] Sent alert to FREE channel -1004268165431 for ${MINT_A} [MOON_TOKEN] (msgId: 301)`,
].join('\n');

async function runTests() {
  console.log('🧪 Starting FreeMessageIdBackfill Tests...');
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

  const sends = parseFreeSends(LOG);

  check('parsea solo los envíos reales (ignora las líneas de actualización)', () => {
    assert.strictEqual(sends.length, 3, `esperaba 3 envíos, obtuve ${sends.length}`);
    assert.deepStrictEqual(
      sends.map((s: any) => s.messageId),
      [258, 259, 301],
      'los msgId deben salir en orden de log'
    );
  });

  check('extrae mint, chat y la marca de tiempo en UTC', () => {
    assert.strictEqual(sends[0].mint, MINT_A);
    assert.strictEqual(sends[0].chatId, '-1004268165431');
    assert.strictEqual(
      sends[0].sentAtMs,
      Date.parse('2026-09-16T08:53:00.260Z'),
      'los timestamps del log están en UTC (igual que el resto del sistema)'
    );
  });

  check('los códigos ANSI de color no rompen el parseo', () => {
    assert.ok(
      sends.some((s: any) => s.mint === MINT_B),
      'la línea con ANSI alrededor de "info:" debe parsearse igual'
    );
  });

  const nowMs = Date.parse('2026-09-16T10:00:00.000Z');
  const plan = planBackfill(sends, nowMs);

  check('por mint conserva el ÚLTIMO envío (el mensaje vigente)', () => {
    const a = plan.entries.find((e: any) => e.mint === MINT_A);
    assert.ok(a, 'el mint A debe estar en el plan');
    assert.strictEqual(a.messageId, 301, 'debe quedarse con el msgId más reciente, no con el primero');
    assert.strictEqual(plan.distinctMints, 2, 'dos mints distintos en total');
  });

  check('el TTL descuenta la antigüedad real de cada envío', () => {
    const b = plan.entries.find((e: any) => e.mint === MINT_B);
    // B se envió a las 09:06:26.826 y la referencia es 10:00:00.000 → 3213.174s (truncado)
    assert.strictEqual(b.ageSec, 3213, `antigüedad esperada 3213s, obtuve ${b.ageSec}`);
    assert.strictEqual(b.ttlSec, TTL_SEC - 3213, 'el TTL restante debe ser 48h − antigüedad');
  });

  check('descarta lo que ya no se puede editar (fuera de la ventana de Telegram)', () => {
    const oldSend = [{
      mint: MINT_B,
      messageId: 100,
      chatId: '-100',
      sentAtMs: nowMs - (TTL_SEC + 60) * 1000,
    }];
    const oldPlan = planBackfill(oldSend, nowMs);
    assert.strictEqual(oldPlan.entries.length, 0, 'una entrada más vieja que la ventana no se siembra');
    assert.strictEqual(oldPlan.expired.length, 1, 'debe contarse como caducada, no desaparecer en silencio');
  });

  check('el plan llega ordenado del mensaje más nuevo al más viejo', () => {
    const times = plan.entries.map((e: any) => e.sentAtMs);
    assert.deepStrictEqual(times, [...times].sort((x, y) => y - x), 'orden descendente por hora de envío');
  });

  check('el nombre de la clave es el mismo que usa el servicio en vivo', () => {
    assert.strictEqual(KEY_PREFIX, 'pulse:fomo:free_msg:');
    assert.ok(MIN_TTL_SEC > 0, 'debe haber un TTL mínimo para no escribir claves que expiran al instante');
  });

  // ── Logs rotados: el backfill no depende de que el log esté sin rotar ────
  // Si mañana se instala rotación, la reconstrucción debe seguir funcionando:
  // se leen los archivos vecinos, comprimidos o no, en los dos esquemas de
  // nombres (logrotate y pm2-logrotate).
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-id-backfill-'));
  const line = (ts: string, mint: string, msgId: number) =>
    `19|pulse-f | [${ts}] info: [FOMO_ALERT] Sent alert to FREE channel -1004268165431 for ${mint} [MOON_TOKEN] (msgId: ${msgId})`;
  try {
    const baseLog = path.join(tmpDir, 'app-out.log');
    fs.writeFileSync(baseLog, line('2026-09-16 12:00:00.000', MINT_A, 500));
    fs.writeFileSync(path.join(tmpDir, 'app-out.log.1'), line('2026-09-16 10:00:00.000', MINT_A, 400));
    fs.writeFileSync(
      path.join(tmpDir, 'app-out__2026-09-16_09-00-00.log.gz'),
      zlib.gzipSync(Buffer.from(line('2026-09-16 09:00:00.000', MINT_B, 300)))
    );
    // Otro log del mismo directorio: NO debe entrar (su prefijo es distinto).
    const otherMint = 'ZZZZdeOtroLog1111111111111111111111111111';
    fs.writeFileSync(path.join(tmpDir, 'app-error.log'), line('2026-09-16 12:30:00.000', otherMint, 999));

    check('descubre el log base y sus rotaciones, y no otros logs del directorio', () => {
      const found = discoverLogSources(baseLog).map((p: string) => path.basename(p));
      assert.ok(found.includes('app-out.log'), 'falta el log base');
      assert.ok(found.includes('app-out.log.1'), 'falta la rotación estilo logrotate');
      assert.ok(found.includes('app-out__2026-09-16_09-00-00.log.gz'), 'falta la rotación estilo pm2-logrotate');
      assert.ok(!found.includes('app-error.log'), 'no debe leer otros logs del directorio');
    });

    check('descomprime los .gz al leer', () => {
      const gzPath = path.join(tmpDir, 'app-out__2026-09-16_09-00-00.log.gz');
      const text = decodeLogBuffer(fs.readFileSync(gzPath), gzPath);
      assert.ok(text.includes('msgId: 300'), 'el contenido del .gz debe leerse completo');
    });

    check('mezcla base + rotados y elige el envío más reciente por marca de tiempo', () => {
      const all = readLogSources(baseLog).flatMap((s: any) => parseFreeSends(s.text));
      const merged = planBackfill(all, Date.parse('2026-09-16T13:00:00.000Z'));
      const a = merged.entries.find((e: any) => e.mint === MINT_A);
      assert.ok(a, 'MINT_A debe estar en el plan');
      assert.strictEqual(a.messageId, 500, 'el log base (más nuevo) gana sobre la rotación .1');
      assert.ok(
        merged.entries.some((e: any) => e.mint === MINT_B),
        'un mint que solo vive en un rotado comprimido debe recuperarse igual'
      );
      assert.ok(
        !merged.entries.some((e: any) => e.mint === otherMint),
        'el envío de otro log no debe colarse'
      );
    });

    check('--single lee solo el archivo indicado (sin buscar rotados)', () => {
      const only = discoverLogSources(baseLog, true);
      assert.strictEqual(only.length, 1, 'con --single solo hay una fuente');
      const sendsOnly = parseFreeSends(readLogSources(baseLog, true)[0].text);
      assert.strictEqual(sendsOnly.length, 1, 'solo el envío del log base');
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  if (failures > 0) throw new Error(`${failures} caso(s) fallaron`);
  console.log('\n🎉 ALL FreeMessageIdBackfill TESTS PASSED!');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
