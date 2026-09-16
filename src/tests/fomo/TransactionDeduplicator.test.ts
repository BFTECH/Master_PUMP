import assert from 'assert';
import { txDeduplicator } from '../../engines/fomo/TransactionDeduplicator';
import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

/**
 * In-memory stand-in for Redis: a hash store (wallet → signature) plus the
 * key/value ops the signature dedup uses. `pipeline()` is faithful enough for
 * the watermark writer (commands are queued and applied on exec).
 */
function makeFakeRedis(state: {
  hash: Record<string, string>;
  expires: Record<string, number>;
  hgetallCalls: number;
  execCalls: number;
  failNextExec: boolean;
}) {
  const redis: any = {
    exists: async (k: string) => (k in state.hash ? 1 : 0),
    set: async (k: string, v: string) => { state.hash[k] = v; return 'OK'; },
    hgetall: async (_k: string) => {
      state.hgetallCalls++;
      return { ...state.hash };
    },
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe: any = {
        hset: (k: string, field: string, value: string) => {
          ops.push(() => { state.hash[field] = value; });
          return pipe;
        },
        expire: (k: string, ttl: number) => {
          ops.push(() => { state.expires[k] = ttl; });
          return pipe;
        },
        exec: async () => {
          state.execCalls++;
          if (state.failNextExec) {
            state.failNextExec = false;
            throw new Error('simulated Redis failure');
          }
          ops.forEach((fn) => fn());
          return [];
        },
      };
      return pipe;
    },
  };
  return redis;
}

async function runTests() {
  console.log('🧪 Starting TransactionDeduplicator Unit Tests...');

  const svc = txDeduplicator as any;
  const state = {
    hash: {} as Record<string, string>,
    expires: {} as Record<string, number>,
    hgetallCalls: 0,
    execCalls: 0,
    failNextExec: false,
  };

  const originalGetRedis = QueueManager.getRedisConnection;
  QueueManager.getRedisConnection = (() => makeFakeRedis(state)) as any;
  // Avoid real 3s timers: the debounce is exercised structurally where needed.
  const originalSchedule = svc.scheduleWatermarkPersist;
  svc.scheduleWatermarkPersist = () => {};

  const reset = () => {
    state.hash = {};
    state.expires = {};
    state.hgetallCalls = 0;
    state.execCalls = 0;
    state.failNextExec = false;
    svc.walletWatermarks.clear();
    svc.dirtyWatermarks.clear();
    svc.memorySet.clear();
    if (svc.watermarkPersistTimer) { clearTimeout(svc.watermarkPersistTimer); svc.watermarkPersistTimer = null; }
  };

  try {
    // ── Test 1 - Cursors are written to Redis and survive a restart ─────
    // The whole point: a restart must resume EXACTLY where the process stopped,
    // not re-bootstrap the wallet (which adopts the newest signature and skips
    // every trade that landed during the restart window).
    reset();
    svc.advanceWatermark('WalletA', 'SIG_A1');
    svc.advanceWatermark('WalletB', 'SIG_B1');
    assert.strictEqual(svc.dirtyWatermarks.size, 2, 'Test 1: both wallets marked dirty');
    assert.ok(state.hash['WalletA'] === undefined, 'Test 1: nothing written before the flush');

    await svc.persistWatermarks();
    assert.strictEqual(state.hash['WalletA'], 'SIG_A1', 'Test 1: cursor written for WalletA');
    assert.strictEqual(state.hash['WalletB'], 'SIG_B1', 'Test 1: cursor written for WalletB');
    assert.ok(state.expires['pulse:fomo:watermarks'] > 0, 'Test 1: TTL applied to the hash');

    // ── Simulate a restart: fresh in-memory state, same Redis ──
    svc.walletWatermarks.clear();
    svc.dirtyWatermarks.clear();
    assert.strictEqual(svc.getWatermark('WalletA'), null, 'Test 1: cursor gone before reload');

    const restored = await svc.loadWatermarks();
    assert.strictEqual(restored, 2, 'Test 1: two cursors restored');
    assert.strictEqual(svc.getWatermark('WalletA'), 'SIG_A1', 'Test 1: WalletA resumed from its cursor');
    assert.strictEqual(svc.getWatermark('WalletB'), 'SIG_B1', 'Test 1: WalletB resumed from its cursor');
    assert.strictEqual(
      svc.getWatermark('WalletA'),
      'SIG_A1',
      'Test 1: a restored cursor means the wallet does NOT re-bootstrap'
    );
    console.log('✅ Test 1 - Watermark cursors persist across restarts');

    // ── Test 2 - The LATEST signature wins for a wallet ─────────────────
    reset();
    svc.advanceWatermark('WalletA', 'SIG_A1');
    svc.advanceWatermark('WalletA', 'SIG_A2');
    svc.advanceWatermark('WalletA', 'SIG_A3');
    await svc.persistWatermarks();
    assert.strictEqual(state.hash['WalletA'], 'SIG_A3', 'Test 2: only the newest cursor is stored');
    assert.strictEqual(svc.dirtyWatermarks.size, 0, 'Test 2: dirty set drained after the flush');
    console.log('✅ Test 2 - The newest signature wins');

    // ── Test 3 - A clean flush with nothing dirty is a no-op ────────────
    reset();
    await svc.persistWatermarks();
    assert.strictEqual(state.execCalls, 0, 'Test 3: no Redis write when nothing changed');
    console.log('✅ Test 3 - Nothing dirty means no write');

    // ── Test 4 - A failed flush keeps the cursors dirty for retry ───────
    // Dropping the cursor on a transient Redis error would mean a blind
    // restart, so the wallets must be re-queued rather than forgotten.
    reset();
    svc.advanceWatermark('WalletA', 'SIG_A1');
    state.failNextExec = true;
    let threw = false;
    try {
      await svc.persistWatermarks();
    } catch {
      threw = true;
    }
    assert.strictEqual(threw, true, 'Test 4: the failure surfaces');
    assert.strictEqual(svc.dirtyWatermarks.has('WalletA'), true, 'Test 4: cursor re-queued for retry');

    await svc.persistWatermarks();
    assert.strictEqual(state.hash['WalletA'], 'SIG_A1', 'Test 4: the retry writes the cursor');
    console.log('✅ Test 4 - A failed flush retries instead of dropping the cursor');

    // ── Test 5 - An empty snapshot restores nothing and does not crash ──
    reset();
    const none = await svc.loadWatermarks();
    assert.strictEqual(none, 0, 'Test 5: empty Redis restores 0 cursors');
    console.log('✅ Test 5 - Empty snapshot is not fatal');

    // ── Test 6 - advanceWatermark schedules the debounced write ─────────
    reset();
    svc.scheduleWatermarkPersist = originalSchedule; // real implementation
    svc.watermarkPersistTimer = null;
    svc.advanceWatermark('WalletA', 'SIG_A1');
    assert.ok(svc.watermarkPersistTimer, 'Test 6: a flush is scheduled');
    const firstTimer = svc.watermarkPersistTimer;
    svc.advanceWatermark('WalletA', 'SIG_A2');
    assert.strictEqual(svc.watermarkPersistTimer, firstTimer, 'Test 6: burst coalesces into one timer');
    clearTimeout(svc.watermarkPersistTimer);
    svc.watermarkPersistTimer = null;
    console.log('✅ Test 6 - Cursor writes are debounced and coalesced');

    console.log('\n🎉 ALL TransactionDeduplicator TESTS PASSED!');
  } finally {
    QueueManager.getRedisConnection = originalGetRedis;
    svc.scheduleWatermarkPersist = originalSchedule;
    if (svc.watermarkPersistTimer) { clearTimeout(svc.watermarkPersistTimer); svc.watermarkPersistTimer = null; }
  }
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
