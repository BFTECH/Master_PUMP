import assert from 'assert';
import { ConvergenceDetector } from '../../engines/smartMoney/ConvergenceDetector';
import {
  FomoFirstBuyFilter,
  FirstBuyStore,
  FirstBuyRecordInput,
} from '../../engines/fomo/FomoFirstBuyFilter';
import { signalSourceGate } from '../../engines/fomo/SignalSourceGate';
import { signalSourceModeService } from '../../engines/fomo/SignalSourceModeService';
import { fomoAlertService } from '../../engines/fomo/FomoAlertService';
import { OnChainValidator } from '../../engines/validation/OnChainValidator';
import { FomoConvergenceState } from '../../models/FomoConvergenceState';
import { TokenIntelligence } from '../../engines/fomo/FomoMarketCap';
import { logger } from '../../shared/logger';
import { FomoBuyEvent } from '../../engines/fomo/types';
import { FomoTier } from '../../models/FomoIdentity';

/**
 * Regression guard for the convergence window (bug found 2026-09-16):
 *
 *  1. The window was closed with `now - item.firstBuyAt`, mixing PROCESSING time
 *     with the first buyer's REAL trade time. Ingestion lag (the FOMO feed runs
 *     minutes behind; ~11% of the events measured arrive >5 min late) was thus
 *     added to the real separation between buyers, so ANY second buyer reset the
 *     window and erased the first one — two buys one minute apart could look
 *     fifteen minutes apart.
 *  2. The reset rebuilt the item with `signaled: false` and no `messageId`, so a
 *     token that had ALREADY been alerted produced a brand-new Telegram message
 *     (duplicate alert) instead of updating the published one.
 */

logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const TOKEN_X = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const WINDOW_MS = (ConvergenceDetector as any).CONVERGENCE_WINDOW_MS as number;

class InMemoryFirstBuyStore implements FirstBuyStore {
  private keys = new Set<string>();
  async insert(rec: FirstBuyRecordInput): Promise<boolean> {
    if (this.keys.has(rec.key)) return false;
    this.keys.add(rec.key);
    return true;
  }
}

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

/** Alert delivery recorder: distinguishes a NEW message from an UPDATE. */
const deliveries: Array<'new' | 'update'> = [];
/** `$set` documents actually written to the durable state. */
const persistedSets: any[] = [];
let nextMessageId = 1000;
let deliverEnabled = true;

/**
 * BUY event at a real trade time `agoMs` in the past (the feed's `createdAt`).
 * `agoMs` is what the pipeline sees as ingestion lag, so the test controls the
 * gap between two REAL trades independently of when they are processed.
 */
function mkEvent(handle: string, sig: string, agoMs: number): FomoBuyEvent {
  return {
    wallet: `W_${handle}`,
    handle,
    signature: sig,
    slot: 0,
    timestamp: new Date(Date.now() - agoMs),
    tokenMint: TOKEN_X,
    marketCap: 20000, // < FOMO ceiling ($45k) and outside the graduation zone
    baseAmount: 1,
    tokenAmount: 100,
    tiers: ['VERIFIED'] as FomoTier[],
    confidence: 'MEDIUM',
    source: 'fomo_feed_signal',
  };
}

function resetBuffer() {
  const buffer = (ConvergenceDetector as any).buffer as Map<string, any>;
  const persistTimers = (ConvergenceDetector as any).persistTimers as Map<string, NodeJS.Timeout>;
  for (const t of persistTimers.values()) clearTimeout(t);
  persistTimers.clear();
  buffer.clear();
  deliveries.length = 0;
  persistedSets.length = 0;
  deliverEnabled = true;
  ConvergenceDetector.firstBuyFilter = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
}

async function runTests() {
  console.log('🧪 Starting ConvergenceWindowReset Regression Tests...');
  console.log(`   ventana configurada: ${Math.round(WINDOW_MS / 60000)}m (${WINDOW_MS} ms)`);

  const buffer = (ConvergenceDetector as any).buffer as Map<string, any>;

  try {
    stubObj(signalSourceGate, 'evaluate', async (wallet: string) => ({
      accepted: true,
      source: 'FOMO',
      wallet,
      handle: String(wallet).replace(/^W_/, ''),
    }));
    stubObj(signalSourceModeService, 'getTopTraders', async () => [] as string[]);
    stubObj(signalSourceModeService, 'getBlacklist', async () => [] as string[]);
    // The public safety API (no more `as any` into private members). The
    // detector reads the verdict object so it can log WHY a mint was dropped.
    stubObj(OnChainValidator, 'assessCriticalSafety', async () => ({
      safe: true,
      reason: 'stubbed',
      deployerRisk: 'UNKNOWN',
      bundled: { value: 0, status: 'VALID', excluded: 0 },
    }));
    // Mirror production: a NEW send sets item.messageId internally; an existing
    // messageId means an EDIT of the published alert.
    stubObj(fomoAlertService, 'sendOrUpdateCanonicalAlert', async (item: any) => {
      if (!deliverEnabled) return undefined; // pausado / sin chat configurado
      if (item.messageId) {
        deliveries.push('update');
        return item.messageId;
      }
      item.messageId = ++nextMessageId;
      deliveries.push('new');
      return item.messageId;
    });
    stubObj(FomoConvergenceState, 'updateOne', async (_filter: any, update: any) => {
      if (update?.$set) persistedSets.push(update.$set);
      return { ok: 1 } as any;
    });
    stubObj(FomoConvergenceState, 'deleteOne', async () => ({ ok: 1 } as any));
    // No HTTP in tests: a young, healthy token.
    ConvergenceDetector.tokenInfoFetcher = async (): Promise<TokenIntelligence> => ({
      marketCap: 20000,
      symbol: 'TEST',
      name: 'Test Token',
      source: 'pump.fun',
      ageMs: 60 * 60 * 1000,
    });

    // ── Test 1: ingestion lag must NOT erase a real co-occurrence ──────────
    // Both trades really happen WINDOW/5 apart (well inside the window), but the
    // first one is processed 2 windows late — the old `now - firstBuyAt` check
    // saw "2 windows" and wiped the first buyer.
    resetBuffer();
    const lagMs = 2 * WINDOW_MS;
    const realGapMs = Math.round(WINDOW_MS / 5);
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', 'lag-a1', lagMs));
    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', 'lag-b1', lagMs - realGapMs));

    const itemLag = buffer.get(TOKEN_X);
    assert.ok(itemLag, 'buffer item must exist');
    assert.strictEqual(
      itemLag.uniqueBuyers.size,
      2,
      `dos compras separadas ${Math.round(realGapMs / 1000)}s en tiempo real deben converger ` +
        `aunque se procesen con ${Math.round(lagMs / 60000)}m de lag (antes se reseteaba y quedaba 1)`
    );
    assert.deepStrictEqual(
      Array.from(itemLag.uniqueBuyers.values())
        .map((b: any) => b.handle)
        .sort(),
      ['alice', 'bob'],
      'both buyers kept'
    );
    console.log(
      `✅ Test 1 - lag de ${Math.round(lagMs / 60000)}m no borra una convergencia real (2 buyers)`
    );

    // ── Test 2: a genuinely closed window reopens WITHOUT a duplicate alert ─
    // Alice trades, her alert goes out. Six minutes later (real time) Bob trades
    // the same token → new window, but the same published message must be edited.
    resetBuffer();
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', 're-a1', WINDOW_MS + 60_000));
    const afterFirst = buffer.get(TOKEN_X);
    assert.ok(afterFirst, 'buffer item must exist after the first buy');
    assert.strictEqual(afterFirst.signaled, true, 'first window sinalizó (alert entregada)');
    const firstMessageId = afterFirst.messageId;
    assert.strictEqual(typeof firstMessageId, 'number', 'messageId recorded');
    assert.deepStrictEqual(deliveries, ['new'], 'la primera alerta es un mensaje NUEVO');

    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', 're-b1', 30_000)); // 6m after alice

    const afterReopen = buffer.get(TOKEN_X);
    assert.ok(afterReopen, 'buffer item must exist after the reopen');
    assert.strictEqual(
      afterReopen.uniqueBuyers.size,
      1,
      'la ventana antigua se descarta: el tramo nuevo empieza en su primer comprador'
    );
    assert.strictEqual(
      afterReopen.messageId,
      firstMessageId,
      'la identidad de entrega se conserva: NO se emite un mensaje nuevo'
    );
    assert.strictEqual(afterReopen.signaled, true, 'signaled se conserva al reabrir');
    assert.deepStrictEqual(
      deliveries,
      ['new', 'update'],
      'la reapertura ACTUALIZA el mensaje existente (antes: ["new","new"] = alerta duplicada)'
    );
    console.log(
      '✅ Test 2 - ventana cerrada de verdad → actualiza el mensaje (sin alerta duplicada)'
    );

    // ── Test 3: reopen with NO previous message keeps signaled=false ────────
    // (Nothing published yet → the new window must be evaluated as a new signal.)
    resetBuffer();
    deliverEnabled = false; // pausado / sin chat: la convergencia no se entrega
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', 'sil-a1', WINDOW_MS + 60_000));
    const silentItem = buffer.get(TOKEN_X);
    assert.strictEqual(silentItem.signaled, false, 'sin entrega, signaled=false');
    assert.strictEqual(silentItem.messageId, undefined, 'sin entrega, sin messageId');

    deliverEnabled = true;
    deliveries.length = 0;
    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', 'sil-b1', 30_000));
    const afterSilentReopen = buffer.get(TOKEN_X);
    assert.strictEqual(afterSilentReopen.signaled, true, 'el tramo nuevo se entrega como señal');
    assert.deepStrictEqual(
      deliveries,
      ['new'],
      'sin mensaje previo la señal se emite como NUEVA (no hay nada que actualizar)'
    );
    console.log('✅ Test 3 - sin mensaje previo, la reapertura emite una señal nueva');

    // ── Test 4: un comprador DENTRO de la ventana acumula (nunca reabre) ───
    resetBuffer();
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', 'in-a1', WINDOW_MS));
    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', 'in-b1', WINDOW_MS - 1000));
    const itemIn = buffer.get(TOKEN_X);
    assert.strictEqual(itemIn.uniqueBuyers.size, 2, '1s dentro de la ventana → convergen');
    assert.deepStrictEqual(deliveries, ['new', 'update'], 'segundo comprador = update');
    console.log('✅ Test 4 - compra dentro de la ventana acumula (update, nunca duplicado)');

    // ── Test 5: una sola magnitud pagada, aunque los campos discrepen ──────
    // Antes, con quote SOL, `quoteSpent` leía `event.quoteSpent` y `solSpent`
    // leía `event.baseAmount`: el mismo trade podía quedar descrito por DOS
    // importes (uno en la alerta, otro en la convicción). Ahora es imposible.
    resetBuffer();
    const divergentBuy = mkEvent('carol', 'spend-c1', 0);
    divergentBuy.quoteSpent = 7;
    divergentBuy.baseAmount = 1; // deliberadamente distinto
    divergentBuy.quoteSymbol = 'SOL';
    await ConvergenceDetector.registerFomoBuy(divergentBuy);
    const carolBuyer = buffer.get(TOKEN_X)?.uniqueBuyers.get('W_carol');
    assert.ok(carolBuyer, 'el buyer debe estar en el buffer');
    assert.strictEqual(carolBuyer.quoteSpent, 7, 'quoteSpent = importe pagado');
    assert.strictEqual(
      carolBuyer.solSpent,
      7,
      'con quote SOL, solSpent es la MISMA magnitud (antes leía baseAmount=1 por su cuenta)'
    );
    console.log('✅ Test 5 - una sola fuente del importe pagado (solSpent === quoteSpent en SOL)');

    // ── Test 6: tokenName es campo del schema Y se persiste ───────────────
    // Mongoose corre en strict mode: un `$set` sobre un path no declarado se
    // DESCARTA. Antes el nombre vivía solo en memoria y se releía con `as any`,
    // así que tras un reinicio quedaba únicamente el respaldo de
    // tokenIntelligence. Ambas mitades (schema + $set) se verifican aquí.
    assert.ok(
      (FomoConvergenceState as any).schema.path('tokenName'),
      'tokenName debe estar declarado en el schema (si no, el $set se descarta en silencio)'
    );
    resetBuffer();
    await ConvergenceDetector.registerFomoBuy(mkEvent('dave', 'name-d1', 0));
    await new Promise((r) => setTimeout(r, 1200)); // debounce de persistencia (1s)
    const writtenTokenName = persistedSets.find((s) => s.tokenName);
    assert.ok(
      writtenTokenName,
      'el $set de persistencia debe incluir tokenName (el nombre enriquecido debe llegar a la DB)'
    );
    assert.strictEqual(writtenTokenName.tokenName, 'Test Token', 'el nombre persistido es el enriquecido');
    console.log('✅ Test 6 - tokenName declarado en el schema y persistido (sobrevive al reinicio)');

    console.log('\n🎉 ALL ConvergenceWindowReset TESTS PASSED!');
  } finally {
    restoreStubs();
    const persistTimers = (ConvergenceDetector as any).persistTimers as Map<string, NodeJS.Timeout>;
    for (const t of persistTimers.values()) clearTimeout(t);
    persistTimers.clear();
    buffer.clear();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
