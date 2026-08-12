import assert from 'assert';
import { fomoWalletMonitor } from '../../engines/fomo/FomoWalletMonitor';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { txDeduplicator } from '../../engines/fomo/TransactionDeduplicator';
import { StrictBuyDetector } from '../../engines/fomo/StrictBuyDetector';
import { FomoWalletIndex } from '../../engines/fomo/FomoWalletIndex';
import { logger } from '../../shared/logger';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

// Minimal mocking utility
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

async function runTests() {
  console.log('🧪 Starting FomoWalletMonitor Unit Tests...');

  let executeFallbackCalls: any[] = [];
  let executeFallbackFn: any = null;

  try {
    // ── Global Mocks ──────────────────────────────────────────────────
    stubObj(FomoWalletIndex, 'getActiveFomoWallets', async () => [
      { wallet: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', handle: 'A', verified: true, tiers: [], fomoRank: 1 },
      { wallet: '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j', handle: 'B', verified: true, tiers: [], fomoRank: 1 },
    ]);
    stubObj(txDeduplicator, 'isDuplicate', async () => false);
    stubObj(txDeduplicator, 'markProcessed', async () => {});
    stubObj(StrictBuyDetector, 'detect', () => ({ isBuy: false }));

    stubObj(RpcPoolManager, 'executeWithTierFallback', async (tier: any, fn: any) => {
      executeFallbackCalls.push({ tier, fn });
      if (executeFallbackFn) return executeFallbackFn(tier, fn);
      return fn({
        getSignaturesForAddress: async () => [],
        getParsedTransaction: async () => null,
      });
    });

    // Helper to reset before each test
    const resetState = () => {
      executeFallbackCalls = [];
      executeFallbackFn = null;
      fomoWalletMonitor.stop();
      (fomoWalletMonitor as any).activePolls.clear();
      (fomoWalletMonitor as any).pendingPolls.clear();
      (fomoWalletMonitor as any).metrics.rpc429 = 0;
      (fomoWalletMonitor as any).metrics.watermarkRetries = 0;
      (fomoWalletMonitor as any).metrics.watermarkGaps = 0;
      (fomoWalletMonitor as any).metrics.coalescedEvents = 0;
      (fomoWalletMonitor as any).metrics.concurrentPollPrevented = 0;
      (fomoWalletMonitor as any).metrics.walletsPolled = 0;
    };

    let advanceCalls: string[] = [];
    stubObj(txDeduplicator, 'advanceWatermark', (wallet: string, sig: string) => {
      advanceCalls.push(sig);
    });

    // ── Test A - 429 Exhaustion ─────────────────────────────────────────
    resetState();
    stubObj(txDeduplicator, 'getWatermark', () => 'T1');
    let callCount = 0;
    executeFallbackFn = async (tier: any, fn: any) => {
      callCount++;
      if (callCount === 1) throw new Error('429 Too Many Requests');
      return [];
    };

    await (fomoWalletMonitor as any).refreshWalletList();
    await (fomoWalletMonitor as any).safePollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', true);
    await (fomoWalletMonitor as any).safePollWallet('5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j', true);

    assert((fomoWalletMonitor as any).metrics.rpc429 > 0, 'Test A: Should track 429');
    assert.strictEqual((fomoWalletMonitor as any).metrics.walletsPolled, 2, 'Test A: Both wallets should be polled despite 429');
    console.log('✅ Test A - 429 exhaustion does not crash scheduler');

    // ── Test B - Burst Chronological ────────────────────────────────────
    resetState();
    advanceCalls = [];
    stubObj(txDeduplicator, 'getWatermark', () => 'T2');
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async () => [{ signature: 'T5' }, { signature: 'T4' }, { signature: 'T3' }, { signature: 'T2' }],
        getParsedTransaction: async () => ({ slot: 1, transaction: {} })
      });
    };

    await (fomoWalletMonitor as any).doPollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
    assert.deepStrictEqual(advanceCalls, ['T3', 'T4', 'T5'], 'Test B: Must process chronologically');
    console.log('✅ Test B - Transaction burst chronological processing');

    // ── Test C - Transaction Failure Stops Watermark ────────────────────
    resetState();
    advanceCalls = [];
    let getParsedCallCount = 0;
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async () => [{ signature: 'T5' }, { signature: 'T4' }, { signature: 'T3' }, { signature: 'T2' }],
        getParsedTransaction: async () => {
          getParsedCallCount++;
          if (getParsedCallCount === 2) return null; // T4 fails (not indexed)
          return { slot: 1, transaction: {} }; // T3 succeeds
        }
      });
    };

    await (fomoWalletMonitor as any).doPollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
    assert.deepStrictEqual(advanceCalls, ['T3'], 'Test C: Watermark stops at T3');
    assert.strictEqual((fomoWalletMonitor as any).metrics.watermarkRetries, 1, 'Test C: Retry metric incremented');
    console.log('✅ Test C - Transaction failure stops watermark');

    // ── Test D - WS Burst Coalescing ────────────────────────────────────
    resetState();
    executeFallbackFn = async () => [];
    const promises = [];
    for (let i = 0; i < 10; i++) {
      promises.push((fomoWalletMonitor as any).safePollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', false));
    }
    await Promise.all(promises);
    assert.strictEqual((fomoWalletMonitor as any).metrics.concurrentPollPrevented, 9, 'Test D: Prevent concurrent');
    assert.strictEqual((fomoWalletMonitor as any).metrics.coalescedEvents, 9, 'Test D: Coalesce events');

    await new Promise(r => setTimeout(r, 150)); // wait for retry
    assert.strictEqual((fomoWalletMonitor as any).metrics.walletsPolled, 2, 'Test D: Exactly 1 retry executed');
    console.log('✅ Test D - WebSocket Burst Coalescing');

    // ── Test E - Concurrent Active Polls ────────────────────────────────
    resetState();
    executeFallbackFn = async () => {
      await new Promise(r => setTimeout(r, 50));
      return [];
    };
    const p1 = (fomoWalletMonitor as any).safePollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', true);
    const p2 = (fomoWalletMonitor as any).safePollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', true);
    await Promise.all([p1, p2]);
    assert.strictEqual((fomoWalletMonitor as any).metrics.concurrentPollPrevented, 1, 'Test E: Concurrent prevented');
    assert.strictEqual((fomoWalletMonitor as any).metrics.walletsPolled, 1, 'Test E: Second poll dropped entirely');
    console.log('✅ Test E - Concurrent active polls strictly prevented');

    // ── Test G1 - Gap Recovery via Pagination ───────────────────────────
    resetState();
    advanceCalls = [];
    stubObj(txDeduplicator, 'getWatermark', () => 'T100');
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (addr: any, opts: any) => {
          if (!opts.before) {
            const sigs = [];
            for (let i = 120; i > 100; i--) sigs.push({ signature: `T${i}` });
            return sigs;
          } else {
            return [{ signature: 'T100' }];
          }
        },
        getParsedTransaction: async () => ({ slot: 1, transaction: {} })
      });
    };

    await (fomoWalletMonitor as any).doPollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
    assert.strictEqual(advanceCalls.length, 20, 'Test G1: Recovered 20 gap transactions');
    assert.strictEqual(advanceCalls[0], 'T101', 'Test G1: Started at T101');
    assert.strictEqual(advanceCalls[19], 'T120', 'Test G1: Ended at T120');
    console.log('✅ Test G1 - Gap Recovery via Pagination');

    // ── Test G2 - Unrecoverable Gap ─────────────────────────────────────
    resetState();
    advanceCalls = [];
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async () => {
          const sigs = [];
          for (let i = 0; i < 20; i++) sigs.push({ signature: `X${Math.random()}` });
          return sigs;
        }
      });
    };

    await (fomoWalletMonitor as any).doPollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
    assert.strictEqual(advanceCalls.length, 0, 'Test G2: Watermark never advanced');
    assert.strictEqual((fomoWalletMonitor as any).metrics.watermarkGaps, 1, 'Test G2: Gap recorded');
    console.log('✅ Test G2 - Unrecoverable Gap');

    // ── Test H - WS + Background Collision ──────────────────────────────
    resetState();
    executeFallbackFn = async () => {
      await new Promise(r => setTimeout(r, 50));
      return [];
    };
    const b1 = (fomoWalletMonitor as any).safePollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', true);
    const b2 = (fomoWalletMonitor as any).safePollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', false);
    await Promise.all([b1, b2]);
    assert.strictEqual((fomoWalletMonitor as any).metrics.concurrentPollPrevented, 1, 'Test H: Concurrent prevented');
    assert.strictEqual((fomoWalletMonitor as any).metrics.coalescedEvents, 1, 'Test H: Coalesced');
    await new Promise(r => setTimeout(r, 150));
    assert.strictEqual((fomoWalletMonitor as any).metrics.walletsPolled, 2, 'Test H: 1 retry executed');
    console.log('✅ Test H - WS + Background collision');

    console.log('\n🎉 ALL FomoWalletMonitor TESTS PASSED!');

  } finally {
    restoreStubs();
    fomoWalletMonitor.stop();
  }
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
