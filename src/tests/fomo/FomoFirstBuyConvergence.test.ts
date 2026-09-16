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
import { FomoConvergenceState } from '../../models/FomoConvergenceState';
import { CacheManager } from '../../shared/cache';
import { logger } from '../../shared/logger';
import { FomoBuyEvent } from '../../engines/fomo/types';
import { FomoTier } from '../../models/FomoIdentity';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const TOKEN_X = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

class InMemoryFirstBuyStore implements FirstBuyStore {
  private keys = new Set<string>();
  async insert(rec: FirstBuyRecordInput): Promise<boolean> {
    if (this.keys.has(rec.key)) return false;
    this.keys.add(rec.key);
    return true;
  }
}

// Minimal mocking utility (same pattern as FomoWalletMonitor.test.ts)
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

function mkEvent(handle: string, mint: string, sig: string): FomoBuyEvent {
  return {
    wallet: `W_${handle}`,
    handle,
    signature: sig,
    slot: 0,
    timestamp: new Date(),
    tokenMint: mint,
    tokenSymbol: 'TOKEN',
    // Por debajo del techo de la clase FOMO ($45k) y fuera de la zona de
    // graduación ($35k-$55k): este test mide el filtro de primer buy y la
    // contabilidad de entrega, no las compuertas de MC.
    marketCap: 20000,
    baseAmount: 1,
    tokenAmount: 100,
    tiers: ['VERIFIED'] as FomoTier[],
    confidence: 'MEDIUM',
    source: 'fomo_feed_signal',
  };
}

async function runTests() {
  console.log('🧪 Starting FomoFirstBuyConvergence Integration Tests...');

  const buffer = (ConvergenceDetector as any).buffer as Map<string, any>;
  const persistTimers = (ConvergenceDetector as any).persistTimers as Map<string, NodeJS.Timeout>;

  const resetBuffer = () => {
    for (const t of persistTimers.values()) clearTimeout(t);
    persistTimers.clear();
    buffer.clear();
  };

  try {
    // ── Global stubs (no DB / RPC / Telegram in unit tests) ────────────────
    stubObj(signalSourceGate, 'evaluate', async (wallet: string) => ({
      accepted: true,
      source: 'FOMO',
      wallet,
      handle: String(wallet).replace(/^W_/, ''),
    }));
    stubObj(signalSourceModeService, 'getTopTraders', async () => [] as string[]);
    stubObj(signalSourceModeService, 'getBlacklist', async () => [] as string[]);
    // Replicate PRODUCTION behavior: the real service sets item.messageId
    // internally before returning it (sendPhoto/sendMessage path). The old
    // `if (messageId && !item.messageId)` check in processConvergence made
    // `signaled` never flip true in prod — this stub must reproduce that so
    // the regression test actually guards the fix.
    stubObj(fomoAlertService, 'sendOrUpdateCanonicalAlert', async (item: any) => {
      item.messageId = 12345;
      return 12345;
    });
    stubObj(FomoConvergenceState, 'updateOne', async () => ({ ok: 1 } as any));

    // Enricher determinista: TOKEN_X es un token REAL (SAMO, ~3.8 años), así que
    // sin inyectar el fetcher este test golpeaba DexScreener en vivo y la
    // compuerta anti-zombie (>48h con comprador único) retenía la señal — dejó de
    // medir lo suyo (primer buy + contabilidad de entrega) y dependía de la red.
    ConvergenceDetector.tokenInfoFetcher = async () => ({
      marketCap: 20000,
      symbol: 'TOKEN',
      name: 'Test Token',
      source: 'pump.fun',
      ageMs: 60 * 60 * 1000,
    });

    // Inject a real filter backed by an in-memory store (mirrors MongoDB).
    ConvergenceDetector.firstBuyFilter = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());

    // Skip the critical safety RPC gate (pre-seed the analysis lock).
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);

    // ── Test 4a: three BUYs from the SAME trader → 1 buyer ─────────────────
    resetBuffer();
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', TOKEN_X, 'a1'));
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', TOKEN_X, 'a2'));
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', TOKEN_X, 'a3'));

    const itemA = buffer.get(TOKEN_X);
    assert.ok(itemA, 'buffer item must exist');
    assert.strictEqual(itemA.uniqueBuyers.size, 1, '3 buys from same trader → 1 buyer');
    // Regression: after a successful send, `signaled` must be true even though
    // sendOrUpdateCanonicalAlert already set item.messageId (the old
    // `!item.messageId` guard made this false and skipped the persist).
    assert.strictEqual(itemA.signaled, true, 'signaled must be true after a successful send');
    assert.strictEqual(itemA.messageId, 12345, 'messageId recorded');
    console.log('✅ Test 4a - 3 BUYs from same trader → 1 buyer (+ signaled persisted)');

    // ── Test 4b: A×3 + B×2 + C×1 → 3 independent buyers ────────────────────
    resetBuffer();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    // New filter instance so the previous test's session state doesn't leak.
    ConvergenceDetector.firstBuyFilter = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());

    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', TOKEN_X, 'a1'));
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', TOKEN_X, 'a2'));
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', TOKEN_X, 'a3'));
    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', TOKEN_X, 'b1'));
    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', TOKEN_X, 'b2'));
    await ConvergenceDetector.registerFomoBuy(mkEvent('charlie', TOKEN_X, 'c1'));

    const itemB = buffer.get(TOKEN_X);
    assert.ok(itemB, 'buffer item must exist');
    assert.strictEqual(
      itemB.uniqueBuyers.size,
      3,
      'A×3 + B×2 + C×1 → 3 independent buyers (not 6)'
    );
    const buyers = Array.from(itemB.uniqueBuyers.values()).map((b: any) => b.handle);
    assert.deepStrictEqual(buyers.sort(), ['alice', 'bob', 'charlie'], 'buyers = A, B, C');

    // Velocity bookkeeping (§12): 2nd / 3rd independent buyer timestamps.
    assert.strictEqual(typeof itemB.secondBuyerAt, 'number', 'secondBuyerAt captured');
    assert.strictEqual(typeof itemB.thirdBuyerAt, 'number', 'thirdBuyerAt captured');
    console.log('✅ Test 4b - A×3 + B×2 + C×1 → 3 independent buyers (+ velocity fields)');

    console.log('\n🎉 ALL FomoFirstBuyConvergence TESTS PASSED!');
  } finally {
    restoreStubs();
    for (const t of (ConvergenceDetector as any).persistTimers.values()) clearTimeout(t);
    (ConvergenceDetector as any).persistTimers.clear();
    (ConvergenceDetector as any).buffer.clear();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
