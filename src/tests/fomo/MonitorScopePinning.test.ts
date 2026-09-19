import assert from 'assert';
import { selectPinnedTopTraderWallets } from '../../engines/fomo/FomoWalletMonitor';
import { denseWindowStart, SAMPLE_INTERVAL_MS } from '../../workers/FomoRoiTrackerCron';
import { DEFAULT_EXIT_RULE } from '../../engines/fomo/ExitRule';

/**
 * Two independent structural guarantees that the reports depend on.
 *
 * A) SCOPE PINNING. Top Traders are selected from FOMO identities while the
 *    observed scope comes from the Kolscan leaderboard. Measured 2026-09-15 the
 *    overlap was 0/12, so no Top Trader was watched at all and the authority
 *    evidence could not exist by construction on the monitor path. The matcher
 *    normalises handles because FomoIdentity stores an optional leading '@' — a
 *    silent mismatch here IS the bug.
 *
 * B) DENSE SAMPLING WINDOW. The exit rule needs several observations inside the
 *    60-min horizon; if the dense window were narrower than the open horizon,
 *    some open trades would never be sampled and first touch would stay
 *    undecidable for exactly the trades still in play.
 */
async function runTests() {
  console.log('🧪 Starting MonitorScopePinning Unit Tests...');

  const index = [
    { wallet: 'W_ALEX', handle: 'alexxxx' },
    { wallet: 'W_CRYPT', handle: '@cryptoolin' },
    { wallet: 'W_OTHER', handle: 'someoneelse' },
  ];

  // ── Test 1 - A Top Trader is pinned even with a leading '@' ─────────
  const pinned = selectPinnedTopTraderWallets(index, ['cryptoolin']);
  assert.deepStrictEqual([...pinned], ['W_CRYPT'], "Test 1: '@cryptoolin' matches the stored '@cryptoolin'");
  console.log('✅ Test 1 - Handles match across the optional @ prefix');

  // ── Test 2 - Case differences do not break the match ────────────────
  assert.deepStrictEqual([...selectPinnedTopTraderWallets(index, ['ALEXxxx'])], ['W_ALEX'], 'Test 2: case-insensitive');
  console.log('✅ Test 2 - Matching is case-insensitive');

  // ── Test 3 - Non-Top-Traders are NOT pinned ─────────────────────────
  // Pinning is a targeted union of 12 wallets, not a way to reintroduce the
  // ~1000 dormant identities that starved the poll loop.
  const none = selectPinnedTopTraderWallets(index, ['nothere']);
  assert.strictEqual(none.size, 0, 'Test 3: an unknown handle pins nothing');
  console.log('✅ Test 3 - Only curated Top Traders are pinned');

  // ── Test 4 - An empty list pins nothing (and never all) ─────────────
  assert.strictEqual(selectPinnedTopTraderWallets(index, []).size, 0, 'Test 4: empty list');
  assert.strictEqual(selectPinnedTopTraderWallets(index, ['', '  ', '@']).size, 0, 'Test 4: blanks normalise away');
  console.log('✅ Test 4 - Empty/blank Top Trader lists pin nothing');

  // ── Test 5 - The dense window is at least as wide as the open horizon ──
  // Any trade still inside its horizon MUST fall inside the dense window,
  // otherwise the sampling budget would skip exactly the open trades.
  const now = 1_800_000_000_000;
  const start = denseWindowStart(now);
  const openHorizonStart = now - DEFAULT_EXIT_RULE.horizonMs;
  assert.ok(
    start <= openHorizonStart,
    `Test 5: dense window starts (${start}) at or before the open horizon (${openHorizonStart})`
  );
  assert.strictEqual(
    now - start,
    DEFAULT_EXIT_RULE.horizonMs + SAMPLE_INTERVAL_MS,
    'Test 5: width is horizon + one cadence, so the sample nearest the deadline is captured'
  );
  console.log('✅ Test 5 - The dense window covers every still-open trade');

  // ── Test 6 - The window is derived from the rule, not hard-coded ────
  // If the horizon is retuned, the sampling window must follow automatically.
  const wider = denseWindowStart(now, { ...DEFAULT_EXIT_RULE, horizonMs: 6 * 60 * 60 * 1000 });
  assert.ok(wider < start, 'Test 6: a longer horizon widens the dense window');
  console.log('✅ Test 6 - The dense window follows the exit-rule horizon');

  console.log('\n🎉 ALL MonitorScopePinning TESTS PASSED!');
}

// Exit explicitly on success: importing FomoWalletMonitor/FomoRoiTrackerCron
// pulls in module-level handles (Redis client, cron timers) that keep the event
// loop alive, so without this the process never ends and the runner reports a
// TIMEOUT for a suite that actually passed.
runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
