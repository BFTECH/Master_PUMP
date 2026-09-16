import assert from 'assert';
import { Markup } from 'telegraf';
import {
  fomoAlertService,
  freeMessageIdKey,
  FREE_MESSAGE_ID_TTL_SEC,
} from '../../engines/fomo/FomoAlertService';
import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

/**
 * Regression guard for the FREE channel's message id (bug found 2026-09-16).
 *
 *   The id lived ONLY in a bounded in-memory Map (`freeMessageIdByMint`), so
 *   every restart — a deploy, or a recycle by the memory ceiling — forgot which
 *   message belonged to which token. The next buyer of a token still alive then
 *   produced a SECOND free message for the same token, while PRO (whose id is
 *   persisted with the convergence) kept updating the one already published.
 *   The id is now persisted in Redis; these tests simulate the restart by
 *   clearing the in-memory cache, which is exactly what a restart does.
 */

logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const MINT = 'FreeDup111111111111111111111111111111111111';
const FREE_CHAT = '-1001234567890';

/** Fake Redis: the surface the free-message-id path actually uses. */
function makeFakeRedis() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  return {
    store,
    ttls,
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string, _ex?: string, ttl?: number) => {
      store.set(k, v);
      if (ttl) ttls.set(k, ttl);
      return 'OK';
    },
  };
}

const sends: Array<{ chatId: string; text: string }> = [];
const edits: Array<{ chatId: string; messageId: number; text: string }> = [];
let nextMessageId = 5000;
let editShouldFail = false;

const fakeTelegram = {
  sendMessage: async (chatId: string, text: string) => {
    sends.push({ chatId, text });
    return { message_id: ++nextMessageId } as any;
  },
  editMessageText: async (chatId: string, messageId: number, _inline: any, text: string) => {
    if (editShouldFail) throw new Error('Bad Request: message to edit not found');
    edits.push({ chatId, messageId, text });
    return true as any;
  },
};

const stubs: any[] = [];
function stubObj(obj: any, method: string, fakeFn: any) {
  const original = obj[method];
  obj[method] = fakeFn;
  stubs.push({ obj, method, original });
}
function restoreStubs() {
  while (stubs.length > 0) {
    const s = stubs.pop();
    s.obj[s.method] = s.original;
  }
}

/** A convergence item with the minimum the canonical format needs. */
function mkItem(): any {
  const buyers = new Map<string, any>();
  buyers.set('W_alice', {
    wallet: 'W_alice',
    handle: 'alice',
    tiers: ['VERIFIED'],
    timestamp: new Date(),
    solSpent: 2,
    quoteSpent: 2,
    quoteSymbol: 'SOL',
    marketCap: 20000,
    dataQuality: 'PROFILED',
  });
  return {
    mint: MINT,
    tokenSymbol: 'FREE',
    tokenName: 'Free Token',
    uniqueBuyers: buyers,
    firstBuyAt: Date.now() - 60_000,
    lastBuyAt: Date.now(),
    marketCapAtTrigger: 20_000,
    signaled: true,
    tokenIntelligence: { name: 'Free Token', symbol: 'FREE', marketCap: 20_000, source: 'pump.fun' },
  };
}

const INTELLIGENCE = { rawScore: 80, calibratedProb: 0.8, signalClass: 'MOON_TOKEN' as const };

function reset() {
  sends.length = 0;
  edits.length = 0;
  nextMessageId = 5000;
  editShouldFail = false;
  (fomoAlertService as any).freeMessageIdByMint.clear();
}

/** Simulates a process restart: only what is IN MEMORY is lost. */
function simulateRestart() {
  (fomoAlertService as any).freeMessageIdByMint.clear();
}

async function deliver(): Promise<void> {
  const keyboard = Markup.inlineKeyboard([[Markup.button.url('👻 BUY', 'https://x.test')]]);
  await (fomoAlertService as any).sendOrUpdateFreeAlert(
    mkItem(),
    'FOMO_TOKEN',
    INTELLIGENCE,
    FREE_CHAT,
    keyboard
  );
}

async function runTests() {
  console.log('🧪 Starting FreeChannelMessageId Tests...');
  const redis = makeFakeRedis();
  const key = freeMessageIdKey(MINT);

  try {
    stubObj(QueueManager, 'getRedisConnection', () => redis as any);
    (fomoAlertService as any).bot = { telegram: fakeTelegram };

    // ── Contrato del almacenamiento ────────────────────────────────────────
    assert.strictEqual(key, `pulse:fomo:free_msg:${MINT}`, 'la clave debe ser por mint');
    assert.strictEqual(
      FREE_MESSAGE_ID_TTL_SEC,
      48 * 60 * 60,
      'el TTL debe ser la ventana de edición de Telegram (48h): más viejo, el id ya no sirve'
    );
    console.log('✅ clave por mint y TTL = ventana de edición de Telegram');

    // ── Test 1: primer aviso = mensaje nuevo, id persistido ────────────────
    reset();
    redis.store.clear();
    redis.ttls.clear();
    await deliver();
    assert.strictEqual(sends.length, 1, 'el primer aviso se envía');
    assert.strictEqual(edits.length, 0, 'no hay nada que editar');
    assert.strictEqual(
      redis.store.get(key),
      String(nextMessageId),
      'el id del mensaje debe quedar en Redis, no solo en memoria'
    );
    assert.strictEqual(
      redis.ttls.get(key),
      FREE_MESSAGE_ID_TTL_SEC,
      'el id persistido debe expirar con su ventana de utilidad'
    );
    console.log('✅ Test 1 - primer aviso: mensaje nuevo y id persistido con TTL');

    // ── Test 2: TRAS UN REINICIO, el mismo token se EDITA (no se duplica) ──
    // Este es el bug: con el id solo en memoria, aquí salía un segundo mensaje.
    simulateRestart();
    await deliver();
    assert.strictEqual(sends.length, 1, 'un reinicio NO debe producir un segundo mensaje para el mismo token');
    assert.strictEqual(edits.length, 1, 'el aviso posterior a un reinicio debe EDITAR el mensaje publicado');
    assert.strictEqual(edits[0].messageId, Number(redis.store.get(key)), 'edita el mensaje cuyo id sobrevivió');
    console.log('✅ Test 2 - reinicio: el mismo token actualiza su mensaje del canal free (sin duplicado)');

    // ── Test 3: mensaje borrado o demasiado viejo → se auto-sana ───────────
    simulateRestart();
    editShouldFail = true; // Telegram ya no acepta el edit
    await deliver();
    assert.strictEqual(sends.length, 2, 'si el edit falla, se envía uno nuevo (no se pierde el aviso)');
    assert.strictEqual(
      redis.store.get(key),
      String(nextMessageId),
      'el id caducado debe reemplazarse por el del mensaje nuevo'
    );
    console.log('✅ Test 3 - edit imposible: se envía uno nuevo y se refresca el id');

    // ── Test 4: Redis caído nunca rompe la entrega ─────────────────────────
    reset();
    redis.store.clear();
    stubObj(QueueManager, 'getRedisConnection', () => null as any);
    await deliver();
    assert.strictEqual(sends.length, 1, 'sin Redis el aviso se entrega igual (la persistencia es best-effort)');
    console.log('✅ Test 4 - sin Redis, la entrega al canal free no se rompe');

    console.log('\n🎉 ALL FreeChannelMessageId TESTS PASSED!');
  } finally {
    restoreStubs();
    (fomoAlertService as any).bot = null;
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
