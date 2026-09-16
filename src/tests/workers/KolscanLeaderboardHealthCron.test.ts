import assert from 'assert';
import { evaluateScope } from '../../workers/KolscanLeaderboardHealthCron';

/**
 * Tests the pure evaluator only: no cron, no Telegram, no filesystem. The
 * thresholds are exercised with values far from the boundaries (5 min = fresh,
 * 4h = stale) so the assertions stay meaningful if the constants are tuned.
 */
async function runTests() {
  console.log('🧪 Starting KolscanLeaderboardHealthCron Unit Tests...');

  const now = Date.now();
  const FRESH = 5 * 60 * 1000;        // 5 min ago
  const HOURS_4 = 4 * 60 * 60 * 1000; // 4h ago

  // ── Test 1 - The file does not exist at all ─────────────────────────
  let v = evaluateScope({ kind: 'missing' }, now);
  assert.strictEqual(v.status, 'unhealthy', 'Test 1: missing file is unhealthy');
  assert.ok(v.reason.includes('NO EXISTE'), 'Test 1: reason names the missing file');
  console.log('✅ Test 1 - Missing file is unhealthy');

  // ── Test 2 - THE SILENT FAILURE: 0 wallets with a FRESH timestamp ────
  // syncLeaderboardToDb() has no guard for an empty parse, so a layout change
  // rewrites the file with count 0 and a fresh updatedAt. A pure staleness
  // check would call this healthy while the observation scope is empty.
  v = evaluateScope({ kind: 'ok', count: 0, updatedAtMs: now - FRESH, mtimeMs: now - FRESH }, now);
  assert.strictEqual(v.status, 'unhealthy', 'Test 2: a fresh timestamp must NOT mask count 0');
  assert.ok(v.reason.includes('0 wallets'), 'Test 2: reason explains the empty export');
  console.log('✅ Test 2 - Zero wallets with a fresh timestamp is caught');

  // ── Test 3 - The crawler stopped exporting ──────────────────────────
  v = evaluateScope({ kind: 'ok', count: 50, updatedAtMs: now - HOURS_4, mtimeMs: now - HOURS_4 }, now);
  assert.strictEqual(v.status, 'unhealthy', 'Test 3: a stale export is unhealthy');
  assert.ok((v.ageMin ?? 0) >= 200, 'Test 3: the age is reported');
  console.log('✅ Test 3 - Stale export is unhealthy');

  // ── Test 4 - Healthy ────────────────────────────────────────────────
  v = evaluateScope({ kind: 'ok', count: 50, updatedAtMs: now - FRESH, mtimeMs: now - FRESH }, now);
  assert.strictEqual(v.status, 'healthy', 'Test 4: a fresh full list is healthy');
  console.log('✅ Test 4 - Fresh full export is healthy');

  // ── Test 5 - No usable updatedAt ────────────────────────────────────
  v = evaluateScope({ kind: 'ok', count: 50, mtimeMs: now - FRESH }, now);
  assert.strictEqual(v.status, 'unhealthy', 'Test 5: missing updatedAt is unhealthy');
  console.log('✅ Test 5 - Missing updatedAt is unhealthy');

  // ── Test 6 - Torn read during a write is NOT an outage ──────────────
  // writeFileSync is not atomic: a read landing mid-write sees half a file.
  // Paging on that would be a false alarm every 2h.
  v = evaluateScope({ kind: 'unreadable', mtimeMs: now - 1000, error: 'Unexpected end of JSON input' }, now);
  assert.strictEqual(v.status, 'healthy', 'Test 6: a torn read right after a write is not an outage');
  assert.strictEqual(v.tornRead, true, 'Test 6: flagged as a torn read for logging');
  console.log('✅ Test 6 - Torn read during a write is tolerated');

  // ── Test 7 - Unreadable AND no longer rewritten is an outage ─────────
  v = evaluateScope({ kind: 'unreadable', mtimeMs: now - HOURS_4, error: 'boom' }, now);
  assert.strictEqual(v.status, 'unhealthy', 'Test 7: unreadable + not rewritten is unhealthy');
  console.log('✅ Test 7 - Unreadable and not rewritten is unhealthy');

  // ── Test 8 - A suspiciously small export warns ──────────────────────
  v = evaluateScope({ kind: 'ok', count: 3, updatedAtMs: now - FRESH, mtimeMs: now - FRESH }, now);
  assert.strictEqual(v.status, 'warn', 'Test 8: a partial parse warns');
  console.log('✅ Test 8 - Suspiciously small export warns');

  console.log('\n🎉 ALL KolscanLeaderboardHealthCron TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
