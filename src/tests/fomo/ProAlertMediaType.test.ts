import assert from 'assert';
import {
  fomoAlertService,
  proMediaTypeKey,
  PRO_MEDIA_TYPE_TTL_SEC,
  isNoCaptionError,
} from '../../engines/fomo/FomoAlertService';
import { fomoChartService } from '../../engines/fomo/FomoChartService';
import { fomoSignalControlService } from '../../engines/fomo/FomoSignalControlService';
import { QueueManager } from '../../queue/QueueManager';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';

/**
 * Guard for how a PRO alert is UPDATED (defect found 2026-09-16).
 *
 *   The delivery kind (photo with caption, or plain text) lived only in a Map,
 *   and the caption-edit failure handler treated EVERY error as proof that the
 *   message was text:
 *
 *     } catch (e) {
 *       this.setBounded(this.mediaTypeByMessageId, item.messageId, 'text');
 *       await this.bot.telegram.editMessageText(...);   // sobre una foto: vuelve a fallar
 *     }
 *
 *   So a transient failure (blip, 429, timeout) on a real PHOTO message marked it
 *   as text FOREVER: the retry failed on the photo, the update was lost, and every
 *   later update of that token took the same broken path. Now only the "no
 *   caption" answer downgrades it, and the kind is remembered in Redis so a
 *   restart does not have to guess.
 */

logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const MINT = 'MediaType11111111111111111111111111111111111';
const PRO_CHAT = '-1009999999999';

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

/** Telegraf surfaces Telegram's reason on `description`. */
function telegramError(description: string): any {
  const e: any = new Error(description);
  e.description = description;
  e.response = { description };
  return e;
}

const calls: string[] = [];
let captionError: any = null;
let textError: any = null;

const fakeTelegram = {
  editMessageCaption: async () => {
    calls.push('editMessageCaption');
    if (captionError) throw captionError;
    return true as any;
  },
  editMessageText: async () => {
    calls.push('editMessageText');
    if (textError) throw textError;
    return true as any;
  },
  sendPhoto: async () => {
    calls.push('sendPhoto');
    return { message_id: 7001 } as any;
  },
  sendMessage: async () => {
    calls.push('sendMessage');
    return { message_id: 7002 } as any;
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

function mkItem(messageId?: number): any {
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
    tokenSymbol: 'PRO',
    tokenName: 'Pro Token',
    uniqueBuyers: buyers,
    firstBuyAt: Date.now() - 60_000,
    lastBuyAt: Date.now(),
    marketCapAtTrigger: 20_000,
    signaled: true,
    messageId,
    tokenIntelligence: { name: 'Pro Token', symbol: 'PRO', marketCap: 20_000, source: 'pump.fun' },
  };
}

const INTELLIGENCE = { rawScore: 80, calibratedProb: 0.8, signalClass: 'CONVERGENCE' as const };

let chartAvailable = true;

async function update(messageId?: number): Promise<number | undefined> {
  return fomoAlertService.sendOrUpdateCanonicalAlert(
    mkItem(messageId),
    'FOMO_TOKEN',
    { wallet: 'W_alice', handle: 'alice', signature: 's', slot: 0, timestamp: new Date(), tokenMint: MINT } as any,
    INTELLIGENCE
  );
}

async function runTests() {
  console.log('🧪 Starting ProAlertMediaType Tests...');
  const redis = makeFakeRedis();
  const prevProChat = (config as any).pulseAlertChatId;
  const prevFreeChat = (config as any).fomoFreeChatId;

  try {
    (config as any).pulseAlertChatId = PRO_CHAT;
    (config as any).fomoFreeChatId = ''; // aislar: aquí se prueba el canal PRO
    (fomoAlertService as any).bot = { telegram: fakeTelegram };
    (fomoAlertService as any).generateChart = async () => (chartAvailable ? Buffer.from('png') : null);
    stubObj(QueueManager, 'getRedisConnection', () => redis as any);
    stubObj(fomoSignalControlService, 'isPaused', async () => false);
    stubObj(fomoChartService, 'getPairAddress', async () => null); // sin red

    // ── Contrato: qué cuenta como "el mensaje no tiene caption" ─────────────
    assert.strictEqual(
      isNoCaptionError(telegramError('Bad Request: there is no caption in the message to edit')),
      true,
      'el mensaje de Telegram sobre ausencia de caption debe reconocerse'
    );
    for (const other of [
      'ETELEGRAM: 429 Too Many Requests: retry after 3',
      'socket hang up',
      'Bad Request: message to edit not found',
      'Bad Request: message is not modified',
    ]) {
      assert.strictEqual(
        isNoCaptionError(telegramError(other)),
        false,
        `"${other}" NO prueba que el mensaje sea texto: no debe degradarlo`
      );
    }
    console.log('✅ contrato: solo "no caption" autoriza a degradar el tipo de mensaje');

    // ── Test 1: un fallo TRANSITORIO no envenena el tipo ───────────────────
    calls.length = 0;
    redis.store.clear();
    captionError = telegramError('ETELEGRAM: 429 Too Many Requests: retry after 3');
    await update(900);
    assert.deepStrictEqual(
      calls,
      ['editMessageCaption'],
      'un fallo transitorio NO debe reintentar como texto (sobre una foto, eso también falla)'
    );
    assert.strictEqual(
      redis.store.get(proMediaTypeKey(900)),
      undefined,
      'un fallo transitorio no debe escribir un tipo que no ha probado (antes: "text" para siempre)'
    );
    console.log('✅ Test 1 - fallo transitorio: el tipo del mensaje queda intacto');

    // ── Test 2: el tipo se recuerda en Redis y evita el intento fallido ────
    calls.length = 0;
    captionError = null;
    redis.store.set(proMediaTypeKey(901), 'text'); // p.ej. escrito por el proceso antes del reinicio
    (fomoAlertService as any).mediaTypeByMessageId.clear(); // reinicio simulado
    await update(901);
    assert.deepStrictEqual(
      calls,
      ['editMessageText'],
      'con el tipo recordado no se adivina "photo": se edita como texto de una vez'
    );
    console.log('✅ Test 2 - reinicio: el tipo recordado evita el intento fallido');

    // ── Test 3: "no caption" SÍ degrada (y queda registrado) ───────────────
    calls.length = 0;
    redis.store.clear();
    (fomoAlertService as any).mediaTypeByMessageId.clear();
    captionError = telegramError('Bad Request: there is no caption in the message to edit');
    await update(902);
    assert.deepStrictEqual(calls, ['editMessageCaption', 'editMessageText'], 'degrada a texto una sola vez');
    assert.strictEqual(redis.store.get(proMediaTypeKey(902)), 'text', 'el tipo real queda registrado');
    captionError = null;
    console.log('✅ Test 3 - "no caption": degrada a texto y lo recuerda');

    // ── Test 4: un mensaje nuevo recuerda cómo se envió ────────────────────
    calls.length = 0;
    redis.store.clear();
    redis.ttls.clear();
    chartAvailable = true;
    const photoId = await update(undefined);
    assert.deepStrictEqual(calls, ['sendPhoto'], 'con gráfico disponible se envía como foto');
    assert.strictEqual(redis.store.get(proMediaTypeKey(photoId!)), 'photo', 'se recuerda que fue foto');
    assert.strictEqual(
      redis.ttls.get(proMediaTypeKey(photoId!)),
      PRO_MEDIA_TYPE_TTL_SEC,
      'el tipo se recuerda solo durante la ventana de edición'
    );

    calls.length = 0;
    chartAvailable = false; // sin gráfico → fallback a texto
    const textId = await update(undefined);
    assert.deepStrictEqual(calls, ['sendMessage'], 'sin gráfico se envía como texto');
    assert.strictEqual(redis.store.get(proMediaTypeKey(textId!)), 'text', 'se recuerda que fue texto');
    console.log('✅ Test 4 - mensaje nuevo: el tipo de entrega queda persistido (foto y texto)');

    console.log('\n🎉 ALL ProAlertMediaType TESTS PASSED!');
  } finally {
    restoreStubs();
    (fomoAlertService as any).bot = null;
    (fomoAlertService as any).mediaTypeByMessageId.clear();
    (config as any).pulseAlertChatId = prevProChat;
    (config as any).fomoFreeChatId = prevFreeChat;
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
