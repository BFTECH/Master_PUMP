import assert from 'assert';
import {
  FomoFirstBuyFilter,
  FirstBuyStore,
  FirstBuyRecordInput,
} from '../../engines/fomo/FomoFirstBuyFilter';
import { logger } from '../../shared/logger';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const TOKEN_X = 'So11111111111111111111111111111111111111112';
const TOKEN_Y = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** In-memory store that mimics the MongoDB unique index on `key`. */
class InMemoryFirstBuyStore implements FirstBuyStore {
  private keys = new Set<string>();
  async insert(rec: FirstBuyRecordInput): Promise<boolean> {
    if (this.keys.has(rec.key)) return false;
    this.keys.add(rec.key);
    return true;
  }
}

async function runTests() {
  console.log('🧪 Starting FomoFirstBuyFilter Unit Tests...');

  try {
    // ── Test 1: first BUY is accepted ──────────────────────────────────────
    {
      const f = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
      const d = await f.checkAndRecord('alice', TOKEN_X, 'e1');
      assert.strictEqual(d.isFirst, true, 'first buy must be FIRST');
      assert.strictEqual(d.reason, 'FIRST', 'reason FIRST');
      console.log('✅ Test 1 - first BUY accepted');
    }

    // ── Test 2: second BUY same trader/token is ignored ────────────────────
    {
      const f = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
      const d1 = await f.checkAndRecord('alice', TOKEN_X, 'e1');
      const d2 = await f.checkAndRecord('alice', TOKEN_X, 'e2');
      assert.strictEqual(d1.reason, 'FIRST', 'first is FIRST');
      assert.strictEqual(d2.reason, 'IGNORE_REPEAT', 'second is IGNORE_REPEAT');
      assert.strictEqual(d2.isFirst, false, 'second must not be first');
      console.log('✅ Test 2 - second BUY (same trader/token) ignored');
    }

    // ── Test 3: two traders, same token, both accepted ─────────────────────
    {
      const f = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
      const d1 = await f.checkAndRecord('alice', TOKEN_X, 'e1');
      const d2 = await f.checkAndRecord('bob', TOKEN_X, 'e2');
      assert.strictEqual(d1.reason, 'FIRST', 'alice FIRST');
      assert.strictEqual(d2.reason, 'FIRST', 'bob FIRST');
      console.log('✅ Test 3 - two traders, same token, both FIRST');
    }

    // ── Test 5: same trader, two tokens, both accepted ─────────────────────
    {
      const f = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
      const d1 = await f.checkAndRecord('alice', TOKEN_X, 'e1');
      const d2 = await f.checkAndRecord('alice', TOKEN_Y, 'e2');
      assert.strictEqual(d1.reason, 'FIRST', 'X FIRST');
      assert.strictEqual(d2.reason, 'FIRST', 'Y FIRST');
      console.log('✅ Test 5 - same trader, two tokens, both FIRST');
    }

    // ── Test 6: handle normalization (@Alice/alice/ALICE → same trader) ────
    {
      const f = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
      assert.strictEqual(FomoFirstBuyFilter.canonicalHandle('@Alice'), 'alice');
      assert.strictEqual(FomoFirstBuyFilter.canonicalHandle('alice'), 'alice');
      assert.strictEqual(FomoFirstBuyFilter.canonicalHandle('ALICE'), 'alice');

      const d1 = await f.checkAndRecord('@Alice', TOKEN_X, 'e1');
      const d2 = await f.checkAndRecord('alice', TOKEN_X, 'e2');
      const d3 = await f.checkAndRecord('ALICE', TOKEN_X, 'e3');
      assert.strictEqual(d1.reason, 'FIRST', '@Alice FIRST');
      assert.strictEqual(d2.reason, 'IGNORE_REPEAT', 'alice repeat');
      assert.strictEqual(d3.reason, 'IGNORE_REPEAT', 'ALICE repeat');
      console.log('✅ Test 6 - handle normalization maps to same canonical trader');
    }

    // ── Test 7: restart/persistence (shared store, new filter instance) ────
    {
      const store = new InMemoryFirstBuyStore();
      const beforeRestart = new FomoFirstBuyFilter(store);
      const d1 = await beforeRestart.checkAndRecord('alice', TOKEN_X, 'e1');
      assert.strictEqual(d1.reason, 'FIRST', 'pre-restart FIRST');

      // New instance = fresh in-memory cache, same backing store (MongoDB).
      const afterRestart = new FomoFirstBuyFilter(store);
      const d2 = await afterRestart.checkAndRecord('alice', TOKEN_X, 'e2');
      assert.strictEqual(d2.isFirst, false, 'post-restart must NOT re-consider first');
      assert.strictEqual(d2.reason, 'IGNORE_REPEAT', 'post-restart repeat');
      console.log('✅ Test 7 - restart does not re-consider a known first buy');
    }

    // ── Test 8: idempotency (same eventId twice → never two FIRST) ─────────
    {
      const f = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
      const d1 = await f.checkAndRecord('alice', TOKEN_X, 'dup-1');
      const d2 = await f.checkAndRecord('alice', TOKEN_X, 'dup-1');
      assert.strictEqual(d1.reason, 'FIRST', 'first is FIRST');
      assert.strictEqual(d2.reason, 'DUPLICATE', 'same eventId → DUPLICATE');
      assert.strictEqual(d2.isFirst, false, 'duplicate must not be FIRST');
      const firsts = [d1, d2].filter(d => d.isFirst).length;
      assert.strictEqual(firsts, 1, 'exactly one FIRST');
      console.log('✅ Test 8 - idempotency (same eventId → FIRST then DUPLICATE)');
    }

    // ── Stats: repeat ratio (§19) ──────────────────────────────────────────
    {
      const f = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
      await f.checkAndRecord('alice', TOKEN_X, 'e1'); // first
      await f.checkAndRecord('alice', TOKEN_X, 'e2'); // repeat
      await f.checkAndRecord('bob', TOKEN_X, 'e3'); // first
      await f.checkAndRecord('alice', TOKEN_X, 'e4'); // repeat
      const s = f.getStats();
      assert.strictEqual(s.total, 4, 'total = 4');
      assert.strictEqual(s.first, 2, 'first = 2');
      assert.strictEqual(s.repeat, 2, 'repeat = 2');
      assert.strictEqual(s.repeatRatio, 0.5, 'repeat ratio = 0.5');
      console.log('✅ Stats - repeat ratio computed correctly');
    }

    console.log('\n🎉 ALL FomoFirstBuyFilter TESTS PASSED!');
  } finally {
    // nothing to clean up (in-memory stores only)
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
