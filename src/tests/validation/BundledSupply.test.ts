import assert from 'assert';
import {
  computeBundledSupplyPct,
  BUNDLED_SUPPLY_MAX_PCT,
  BUNDLED_TOP_N,
} from '../../engines/validation/OnChainValidator';

/**
 * The bundled-supply rule ("top-5 holders > 80% of supply → drop") is only
 * meaningful over HOLDERS. Measured 2026-09-19: the pump.fun bonding-curve
 * vault held 99.85% of a fresh token and was being counted as a holder, so the
 * gate dropped 61 of the 73 tokens it evaluated. These tests pin the exclusion
 * on the exact shape observed live (addresses shortened).
 */
const SUPPLY = 1_000_000_000;
const CURVE_VAULT = 'BrPjjbYq8AzamJ2dCn5uimk4mFkTbMQDrHqr7JGb7HVD';
const CURVE_PDA = '48h9W5B89RGUk8YyBeaaXdtXZQoHnPcuAX59QsSy5c5D';
const POOL = 'PoolAddress11111111111111111111111111111111';

async function runTests() {
  console.log('🧪 Starting BundledSupply Unit Tests...');

  // ── Test 1 - Live shape: curve vault holds 99.85%, one real buyer 0.15% ──
  const live = [
    { address: CURVE_VAULT, uiAmount: 998_508_993 },
    { address: 'Buyer1', uiAmount: 1_491_007 },
    { address: 'Empty1', uiAmount: 0 },
    { address: 'Empty2', uiAmount: 0 },
    { address: 'Empty3', uiAmount: 0 },
  ];
  let r = computeBundledSupplyPct(live, SUPPLY);
  assert.ok(r.pct > BUNDLED_SUPPLY_MAX_PCT, 'Test 1: WITHOUT context the curve trips the rule (the old bug)');
  r = computeBundledSupplyPct(live, SUPPLY, { protocolTokenAccounts: [CURVE_VAULT] });
  assert.strictEqual(r.excluded, 1, 'Test 1: the curve vault is excluded');
  assert.ok(Math.abs(r.pct - 0.1491007) < 1e-6, `Test 1: only the real buyer counts (${r.pct}%)`);
  assert.ok(r.pct <= BUNDLED_SUPPLY_MAX_PCT, 'Test 1: a fresh token with one buyer is SAFE');
  console.log('✅ Test 1 - Bonding-curve vault excluded by token-account address');

  // ── Test 2 - A REAL bundle still trips after the exclusion ────────────
  const bundled = [
    { address: CURVE_VAULT, uiAmount: 100_000_000 },
    { address: 'Sniper1', uiAmount: 300_000_000 },
    { address: 'Sniper2', uiAmount: 250_000_000 },
    { address: 'Sniper3', uiAmount: 200_000_000 },
    { address: 'Sniper4', uiAmount: 100_000_000 },
    { address: 'Retail', uiAmount: 5_000_000 },
  ];
  r = computeBundledSupplyPct(bundled, SUPPLY, { protocolTokenAccounts: [CURVE_VAULT] });
  assert.strictEqual(r.excluded, 1, 'Test 2: curve excluded');
  assert.strictEqual(r.considered.length, BUNDLED_TOP_N, 'Test 2: top-N of the REMAINING holders');
  assert.ok(Math.abs(r.pct - 85.5) < 1e-9, `Test 2: snipers hold 85.5% (${r.pct}%)`);
  assert.ok(r.pct > BUNDLED_SUPPLY_MAX_PCT, 'Test 2: a real bundle is still DROPPED');
  console.log('✅ Test 2 - Excluding the curve does not blind the rule to real bundles');

  // ── Test 3 - Graduated token: pool vault excluded by OWNER ────────────
  const graduated = [
    { address: 'PoolVaultTokenAcct', uiAmount: 850_000_000, owner: POOL },
    { address: 'Holder1', uiAmount: 60_000_000, owner: 'W1' },
    { address: 'Holder2', uiAmount: 40_000_000, owner: 'W2' },
  ];
  r = computeBundledSupplyPct(graduated, SUPPLY, { protocolOwners: [CURVE_PDA, POOL] });
  assert.strictEqual(r.excluded, 1, 'Test 3: pool vault excluded via owner');
  assert.ok(Math.abs(r.pct - 10) < 1e-9, `Test 3: holders own 10% (${r.pct}%)`);
  // Same accounts WITHOUT owners resolved: the owner rule cannot apply.
  r = computeBundledSupplyPct(graduated.map(({ owner: _o, ...a }) => a), SUPPLY, { protocolOwners: [POOL] });
  assert.strictEqual(r.excluded, 0, 'Test 3: unknown owners are never excluded (no guessing)');
  console.log('✅ Test 3 - Pool vault excluded by owner only when the owner is known');

  // ── Test 4 - Edge cases ───────────────────────────────────────────────
  r = computeBundledSupplyPct([], SUPPLY, {});
  assert.strictEqual(r.pct, 0, 'Test 4: no accounts → 0%');
  r = computeBundledSupplyPct(live, 0, {});
  assert.strictEqual(r.pct, 0, 'Test 4: zero supply never divides by zero');
  r = computeBundledSupplyPct([{ address: 'A', uiAmount: null }], SUPPLY, {});
  assert.strictEqual(r.pct, 0, 'Test 4: null uiAmount counts as 0');
  console.log('✅ Test 4 - Edge cases');

  console.log('\n🎉 ALL BundledSupply TESTS PASSED!');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
