import assert from 'assert';
import { fomoWalletMonitor } from '../../engines/fomo/FomoWalletMonitor';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { txDeduplicator } from '../../engines/fomo/TransactionDeduplicator';
import { StrictBuyDetector } from '../../engines/fomo/StrictBuyDetector';
import { FomoWalletIndex } from '../../engines/fomo/FomoWalletIndex';
import { QueueManager } from '../../queue/QueueManager';
import { config } from '../../shared/config';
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

/**
 * Faithful stand-in for getSignaturesForAddress: honours the `until` bound
 * (exclusive) and the `limit`, returning newest-first — exactly like the live
 * RPC (see the note on FomoWalletMonitor.fetchSignatures). `all` must be
 * newest-first.
 */
function sigsNewerThan(all: any[], opts: any): any[] {
  let newer = all;
  if (opts && opts.until) {
    const i = all.findIndex((s) => s.signature === opts.until);
    newer = i === -1 ? all : all.slice(0, i);
  }
  const limit = opts && opts.limit !== undefined ? opts.limit : newer.length;
  return newer.slice(0, limit);
}

async function runTests() {
  console.log('🧪 Starting FomoWalletMonitor Unit Tests...');

  let executeFallbackCalls: any[] = [];
  let executeFallbackFn: any = null;

  // In-memory stand-in for Redis, backing the noisy-wallet snapshot.
  let redisStore: Record<string, string> = {};
  const fakeRedis: any = {
    get: async (k: string) => (k in redisStore ? redisStore[k] : null),
    set: async (k: string, v: string) => { redisStore[k] = v; return 'OK'; },
    del: async (k: string) => { const had = k in redisStore; delete redisStore[k]; return had ? 1 : 0; },
  };

  try {
    // ── Global Mocks ──────────────────────────────────────────────────
    stubObj(QueueManager, 'getRedisConnection', () => fakeRedis);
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
      (fomoWalletMonitor as any).metrics.backlogSkips = 0;
      (fomoWalletMonitor as any).metrics.backlogPollSkips = 0;
      (fomoWalletMonitor as any).metrics.staleSignalsSkipped = 0;
      (fomoWalletMonitor as any).noisyWallets.clear();
      (fomoWalletMonitor as any).consecutiveSkips.clear();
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
    const burst = [{ signature: 'T5' }, { signature: 'T4' }, { signature: 'T3' }, { signature: 'T2' }];
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => sigsNewerThan(burst, opts),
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
    const burstC = [{ signature: 'T5' }, { signature: 'T4' }, { signature: 'T3' }, { signature: 'T2' }];
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => sigsNewerThan(burstC, opts),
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

    // ── Test G1 - Dense backlog INSIDE the window is fully processed ────
    resetState();
    advanceCalls = [];
    stubObj(txDeduplicator, 'getWatermark', () => 'T100');
    const dense: any[] = [];
    for (let i = 120; i > 100; i--) dense.push({ signature: `T${i}` }); // newest-first
    let seenUntil: any = undefined;
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => {
          seenUntil = opts.until;
          return sigsNewerThan(dense, opts);
        },
        getParsedTransaction: async () => ({ slot: 1, transaction: {} })
      });
    };

    await (fomoWalletMonitor as any).doPollWallet('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM');
    assert.strictEqual(seenUntil, 'T100', 'Test G1: asks only for signatures newer than the watermark');
    assert.strictEqual(advanceCalls.length, 20, 'Test G1: Recovered all 20 pending transactions');
    assert.strictEqual(advanceCalls[0], 'T101', 'Test G1: Started at T101');
    assert.strictEqual(advanceCalls[19], 'T120', 'Test G1: Ended at T120');
    assert.strictEqual((fomoWalletMonitor as any).metrics.backlogSkips, 0, 'Test G1: no skip needed');
    console.log('✅ Test G1 - Dense backlog within the window');

    // ── Test G2 - Mention flood: skips the tail instead of stalling ──────
    // Regression guard for the reported bug: a wallet mentioned in thousands of
    // third-party transactions produced a watermark that was never found within
    // the pagination window, so the poll returned WITHOUT advancing and the
    // wallet stayed permanently blind (every cycle re-logged the same gap).
    resetState();
    advanceCalls = [];
    stubObj(txDeduplicator, 'getWatermark', () => 'OLD');
    const addr = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    const WINDOW = (fomoWalletMonitor as any).constructor.SIGS_PER_POLL;
    (fomoWalletMonitor as any).usingWebSocket = true; // escalation only applies with a live WS
    const flood: any[] = [];
    for (let i = WINDOW * 2; i >= 1; i--) flood.push({ signature: `X${i}` }); // newest-first, beyond the window
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => sigsNewerThan(flood, opts),
        getParsedTransaction: async () => ({ slot: 1, transaction: {} })
      });
    };

    await (fomoWalletMonitor as any).doPollWallet(addr);
    assert.strictEqual(advanceCalls.length, WINDOW, `Test G2: processed exactly the ${WINDOW}-signature window`);
    assert.strictEqual(advanceCalls[WINDOW - 1], `X${WINDOW * 2}`, 'Test G2: ends at the NEWEST signature (watermark moved forward)');
    assert.strictEqual((fomoWalletMonitor as any).metrics.backlogSkips, 1, 'Test G2: backlog skip recorded');
    assert.strictEqual(
      (fomoWalletMonitor as any).noisyWallets.get(addr),
      (fomoWalletMonitor as any).constructor.BACKLOG_SKIP_BASE_COOLDOWN,
      'Test G2: noisy wallet backed off in the background loop'
    );
    console.log('✅ Test G2 - Mention flood skips the tail and never stalls');

    // ── Test G3 - Backoff escalates on consecutive skips ────────────────
    // A wallet that is only ever mentioned must become progressively cheaper to
    // watch: the cooldown doubles per consecutive skip and is capped.
    resetState();
    advanceCalls = [];
    const C = (fomoWalletMonitor as any).constructor;
    const addr3 = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    (fomoWalletMonitor as any).usingWebSocket = true; // escalation only applies with a live WS
    stubObj(txDeduplicator, 'getWatermark', () => 'OLD');
    const flood3: any[] = [];
    for (let i = C.SIGS_PER_POLL * 2; i >= 1; i--) flood3.push({ signature: `Z${i}` });
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => sigsNewerThan(flood3, opts),
        getParsedTransaction: async () => ({ slot: 1, transaction: {} })
      });
    };

    const base = C.BACKLOG_SKIP_BASE_COOLDOWN;
    const observed: number[] = [];
    for (let i = 0; i < 4; i++) {
      await (fomoWalletMonitor as any).doPollWallet(addr3);
      observed.push((fomoWalletMonitor as any).noisyWallets.get(addr3));
    }
    assert.deepStrictEqual(observed, [base, base * 2, base * 4, base * 8], 'Test G3: cooldown doubles per consecutive skip');

    for (let i = 0; i < 12; i++) await (fomoWalletMonitor as any).doPollWallet(addr3);
    assert.strictEqual(
      (fomoWalletMonitor as any).noisyWallets.get(addr3),
      C.BACKLOG_SKIP_MAX_COOLDOWN,
      'Test G3: cooldown is capped (never unbounded)'
    );
    assert.strictEqual((fomoWalletMonitor as any).metrics.backlogSkips, 16, 'Test G3: every skip counted');
    console.log('✅ Test G3 - Backoff escalates on consecutive skips and caps');

    // ── Test G4 - A detected BUY resets the escalation ──────────────────
    // Escalation must never penalise a wallet that actually trades: one buy puts
    // it straight back to the base cadence.
    resetState();
    advanceCalls = [];
    const addr4 = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    (fomoWalletMonitor as any).usingWebSocket = true; // escalation only applies with a live WS
    (fomoWalletMonitor as any).activeWallets.set(addr4, { wallet: addr4, handle: 'A', tiers: [], verified: true });
    stubObj(txDeduplicator, 'getWatermark', () => 'OLD');
    const flood4: any[] = [];
    for (let i = C.SIGS_PER_POLL * 2; i >= 1; i--) flood4.push({ signature: `Y${i}` });
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => sigsNewerThan(flood4, opts),
        getParsedTransaction: async () => ({ slot: 1, transaction: {} })
      });
    };

    for (let i = 0; i < 4; i++) await (fomoWalletMonitor as any).doPollWallet(addr4);
    const escalated = (fomoWalletMonitor as any).noisyWallets.get(addr4);
    assert.ok(escalated > base, 'Test G4: escalated while no buy was detected');

    // A real BUY lands inside the flooded window.
    stubObj(StrictBuyDetector, 'detect', () => ({
      isBuy: true, tokenMint: 'Mint111', baseAmount: 2, tokenAmount: 1000,
      confidence: 'HIGH', reason: 'SOL_SPENT(2)_TOKEN_RECEIVED(1000)_SWAP_DETECTED'
    }));
    const buysBefore = (fomoWalletMonitor as any).metrics.confirmedBuys;
    await (fomoWalletMonitor as any).doPollWallet(addr4);

    assert.ok((fomoWalletMonitor as any).metrics.confirmedBuys > buysBefore, 'Test G4: the buy was detected');
    assert.strictEqual((fomoWalletMonitor as any).noisyWallets.get(addr4), base, 'Test G4: escalation dropped back to the base');
    assert.strictEqual((fomoWalletMonitor as any).consecutiveSkips.get(addr4), 1, 'Test G4: streak restarted at 1');
    console.log('✅ Test G4 - A detected BUY resets the escalation');

    // ── Test G5 - No backoff while the WebSocket is DOWN ────────────────
    // Without the realtime trigger, polling is the only detection path: backing
    // off there would silently turn a late signal into a lost one.
    resetState();
    advanceCalls = [];
    const addr5 = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    stubObj(txDeduplicator, 'getWatermark', () => 'OLD');
    (fomoWalletMonitor as any).usingWebSocket = false;
    const flood5: any[] = [];
    for (let i = C.SIGS_PER_POLL * 2; i >= 1; i--) flood5.push({ signature: `W${i}` });
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => sigsNewerThan(flood5, opts),
        getParsedTransaction: async () => ({ slot: 1, transaction: {} })
      });
    };

    for (let i = 0; i < 3; i++) await (fomoWalletMonitor as any).doPollWallet(addr5);
    assert.strictEqual((fomoWalletMonitor as any).noisyWallets.has(addr5), false, 'Test G5: no backoff while the WS is down');
    assert.strictEqual((fomoWalletMonitor as any).consecutiveSkips.has(addr5), false, 'Test G5: streak not inflated by the outage');
    assert.strictEqual((fomoWalletMonitor as any).metrics.backlogSkips, 3, 'Test G5: skips are still counted');
    console.log('✅ Test G5 - No backoff escalation while the WebSocket is down');

    // ── Test G6 - Losing the WS drops existing backoffs ─────────────────
    // A wallet already escalated must return to full cadence the moment the
    // socket drops, instead of staying blind for up to ~53 min.
    (fomoWalletMonitor as any).usingWebSocket = true;
    await (fomoWalletMonitor as any).doPollWallet(addr5);
    assert.ok((fomoWalletMonitor as any).noisyWallets.get(addr5) > 0, 'Test G6: escalated while the WS was up');

    (fomoWalletMonitor as any).closeWebSocket();
    assert.strictEqual((fomoWalletMonitor as any).noisyWallets.size, 0, 'Test G6: backoff cleared on WS loss');
    assert.strictEqual((fomoWalletMonitor as any).consecutiveSkips.get(addr5), 1, 'Test G6: streak history survives the outage');
    assert.strictEqual((fomoWalletMonitor as any).usingWebSocket, false, 'Test G6: WS flagged down');
    console.log('✅ Test G6 - WebSocket loss drops the backoff');

    // ── Test G7 - Escalation survives a restart (persisted in Redis) ────
    // Restarts used to reset every cooldown, so a permanently-spammed wallet
    // re-flooded the poll loop right after each deploy. The escalation must be
    // written through as it changes and restored on start.
    resetState();
    advanceCalls = [];
    redisStore = {};
    // G4 stubbed a BUY; restore no-buy so the escalation is not cleared each poll.
    stubObj(StrictBuyDetector, 'detect', () => ({ isBuy: false }));
    const addr7 = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    (fomoWalletMonitor as any).usingWebSocket = true;
    (fomoWalletMonitor as any).activeWallets.set(addr7, { wallet: addr7, handle: 'A', tiers: [], verified: true });
    stubObj(txDeduplicator, 'getWatermark', () => 'OLD');
    const flood7: any[] = [];
    for (let i = C.SIGS_PER_POLL * 2; i >= 1; i--) flood7.push({ signature: `P${i}` });
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => sigsNewerThan(flood7, opts),
        getParsedTransaction: async () => ({ slot: 1, transaction: {} })
      });
    };

    for (let i = 0; i < 3; i++) await (fomoWalletMonitor as any).doPollWallet(addr7);
    const escalated7 = (fomoWalletMonitor as any).noisyWallets.get(addr7);
    const streak7 = (fomoWalletMonitor as any).consecutiveSkips.get(addr7);
    assert.strictEqual(escalated7, base * 4, 'Test G7: escalated to base*4 after 3 skips');

    // Flush the debounced write and inspect what a restart would find.
    await (fomoWalletMonitor as any).persistNoisyState();
    const noisyKey = (fomoWalletMonitor as any).constructor.NOISY_STATE_KEY;
    assert.ok(redisStore[noisyKey], 'Test G7: snapshot written to Redis');
    const saved7 = JSON.parse(redisStore[noisyKey]);
    assert.strictEqual(saved7[addr7].streak, streak7, 'Test G7: streak persisted');
    assert.strictEqual(saved7[addr7].cooldown, escalated7, 'Test G7: cooldown persisted');

    // ── Simulate a restart: fresh in-memory state, same scope ──
    (fomoWalletMonitor as any).noisyWallets.clear();
    (fomoWalletMonitor as any).consecutiveSkips.clear();
    await (fomoWalletMonitor as any).loadNoisyState();
    assert.strictEqual((fomoWalletMonitor as any).noisyWallets.get(addr7), escalated7, 'Test G7: cooldown restored after restart');
    assert.strictEqual((fomoWalletMonitor as any).consecutiveSkips.get(addr7), streak7, 'Test G7: streak restored after restart');

    // ── Out-of-scope entries are NOT resurrected ──
    redisStore[noisyKey] = JSON.stringify({
      [addr7]: { streak: 9, cooldown: 99 },
      ghostWallet: { streak: 5, cooldown: 50 },
    });
    (fomoWalletMonitor as any).noisyWallets.clear();
    (fomoWalletMonitor as any).consecutiveSkips.clear();
    await (fomoWalletMonitor as any).loadNoisyState();
    assert.strictEqual((fomoWalletMonitor as any).noisyWallets.has('ghostWallet'), false, 'Test G7: out-of-scope entry pruned on load');
    assert.strictEqual((fomoWalletMonitor as any).noisyWallets.get(addr7), 99, 'Test G7: in-scope entry still restored');

    // ── A shutdown must NOT erase the snapshot ──
    // stop() clears the maps silently; a debounced write leaking past it would
    // see an empty state and DEL the key, losing the escalation we just restored.
    (fomoWalletMonitor as any).scheduleNoisyPersist();
    fomoWalletMonitor.stop();
    await new Promise(r => setTimeout(r, 50));
    assert.ok(redisStore[noisyKey], 'Test G7: shutdown did not erase the snapshot');
    assert.strictEqual(JSON.parse(redisStore[noisyKey])[addr7].cooldown, 99, 'Test G7: snapshot intact after shutdown');
    console.log('✅ Test G7 - Escalation persists across restarts');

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

    // ── Test I - Stale trades are skipped without stalling the cursor ────
    // Cursor persistence means a restart resumes from the last processed
    // signature and re-processes the downtime gap. Those trades are hours old
    // (no longer actionable) and must be dropped WITHOUT emitting, while the
    // cursor still advances so the gap closes and the poll never stalls.
    resetState();
    advanceCalls = [];
    const addrI = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    (fomoWalletMonitor as any).activeWallets.set(addrI, { wallet: addrI, handle: 'A', tiers: [], verified: true });
    stubObj(txDeduplicator, 'getWatermark', () => 'OLD_WM');
    let detectCallsI = 0;
    stubObj(StrictBuyDetector, 'detect', () => {
      detectCallsI++;
      return {
        isBuy: true, tokenMint: 'Mint111', baseAmount: 2, tokenAmount: 1000,
        confidence: 'HIGH', reason: 'SOL_SPENT(2)_TOKEN_RECEIVED(1000)_SWAP_DETECTED'
      };
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const tooOldSec = nowSec - Math.ceil(config.fomoMaxSignalAgeMs / 1000) - 60;
    // newest-first; the watermark is the oldest, so only the two above are pending
    const sigsI = [
      { signature: 'FRESH_1', blockTime: nowSec, err: null },
      { signature: 'STALE_1', blockTime: tooOldSec, err: null },
      { signature: 'OLD_WM', blockTime: tooOldSec - 1000, err: null },
    ];
    let seenUntilI: any;
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => {
          seenUntilI = opts.until;
          return sigsNewerThan(sigsI, opts);
        },
        getParsedTransaction: async () => ({ slot: 1, blockTime: nowSec, transaction: {} })
      });
    };

    const buysBeforeI = (fomoWalletMonitor as any).metrics.confirmedBuys;
    await (fomoWalletMonitor as any).doPollWallet(addrI);

    assert.strictEqual(seenUntilI, 'OLD_WM', 'Test I: resumes from the restored cursor');
    assert.strictEqual((fomoWalletMonitor as any).metrics.staleSignalsSkipped, 1, 'Test I: the stale trade was skipped');
    assert.strictEqual(detectCallsI, 1, 'Test I: the detector only ran for the FRESH signature');
    assert.strictEqual((fomoWalletMonitor as any).metrics.confirmedBuys, buysBeforeI + 1, 'Test I: the fresh trade was signaled');
    assert.deepStrictEqual(advanceCalls, ['STALE_1', 'FRESH_1'], 'Test I: cursor advanced past the stale sig (no stall)');
    console.log('✅ Test I - Stale trades are skipped without stalling the cursor');

    // ── Test J - An unreadable signature is skipped, never stalls the wallet ─
    // A transaction version the RPC refuses to hand back can NEVER become
    // readable, so retrying it is pointless. The old behaviour (return false)
    // left the watermark behind, so the next poll hit the SAME signature and the
    // wallet went silent forever.
    resetState();
    advanceCalls = [];
    const addrJ = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    (fomoWalletMonitor as any).activeWallets.set(addrJ, { wallet: addrJ, handle: 'A', tiers: [], verified: true });
    stubObj(txDeduplicator, 'getWatermark', () => 'T2');
    stubObj(StrictBuyDetector, 'detect', () => ({ isBuy: false }));
    (fomoWalletMonitor as any).metrics.unreadableSignatures = 0;
    (fomoWalletMonitor as any).metrics.watermarkRetries = 0;
    const burstJ = [{ signature: 'T5' }, { signature: 'T4' }, { signature: 'T3' }, { signature: 'T2' }];
    let parsedJ = 0;
    executeFallbackFn = async (tier: any, fn: any) => {
      return fn({
        getSignaturesForAddress: async (_addr: any, opts: any) => sigsNewerThan(burstJ, opts),
        getParsedTransaction: async (sig: string) => {
          parsedJ++;
          if (sig === 'T3') {
            throw new Error(
              'failed to get transaction: Transaction version (1) is not supported by the requesting ' +
              'client. Please try the request again with the following configuration parameter: ' +
              '"maxSupportedTransactionVersion": 1'
            );
          }
          return { slot: 1, transaction: {} };
        },
      });
    };

    await (fomoWalletMonitor as any).doPollWallet(addrJ);
    assert.strictEqual((fomoWalletMonitor as any).metrics.unreadableSignatures, 1, 'Test J: unreadable sig counted');
    assert.strictEqual((fomoWalletMonitor as any).metrics.watermarkRetries, 0, 'Test J: NOT a retryable failure');
    assert.deepStrictEqual(advanceCalls, ['T3', 'T4', 'T5'], 'Test J: cursor advanced past it (no stall)');
    assert.strictEqual(parsedJ, 3, 'Test J: the remaining signatures were still parsed');
    console.log('✅ Test J - Unsupported tx version is skipped, never stalls the wallet');

    // ── Test K - Only the version error is "permanently unreadable" ────────
    // Anything transient must keep returning false, or we would silently skip
    // real trades on a mere RPC hiccup.
    const isUnreadable = (fomoWalletMonitor.constructor as any).isUnreadableSignatureError;
    assert.strictEqual(
      isUnreadable(new Error('Transaction version (1) is not supported by the requesting client')),
      true, 'Test K: version error is unreadable'
    );
    // Client-side shape: web3.js (superstruct) rejecting a response whose
    // `version` it cannot deserialize. Must be unreadable too, or it is retried
    // forever (4,300+ occurrences on 2026-09-18 while the cursor stalled).
    assert.strictEqual(
      isUnreadable(new Error('At path: version -- Expected the value to satisfy a union of `literal | literal`, but received: 1')),
      true, 'Test K: superstruct version rejection is unreadable'
    );
    assert.strictEqual(
      isUnreadable(new Error("timeout of 8000ms exceeded — operation aborted (tier 'parsing')")),
      false, 'Test K: timeout stays retryable'
    );
    assert.strictEqual(isUnreadable(new Error('429 Too Many Requests')), false, 'Test K: 429 stays retryable');
    assert.strictEqual(isUnreadable(new Error('fetch failed')), false, 'Test K: network error stays retryable');
    assert.strictEqual(isUnreadable(new Error('RPC has not indexed the tx yet')), false, 'Test K: not-indexed stays retryable');
    assert.strictEqual(isUnreadable(undefined), false, 'Test K: undefined is safe');
    console.log('✅ Test K - Only the tx-version error is permanently unreadable');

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
