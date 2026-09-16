import assert from 'assert';
import {
  evaluateExitRule,
  summarizeExitRule,
  DEFAULT_EXIT_RULE,
  EXIT_RULE_VERSION,
} from '../../engines/fomo/ExitRule';

/**
 * The point of the exit rule is ORDERING. The previous definition ("peak ROI >
 * 0%") called any token that ever rose above entry a win, so a token that fell
 * -40% and only later spiked +60% counted as a win even though a trader with a
 * stop loss was already out. Every test below pins an ordering, not just a level.
 */
const T0 = 1_700_000_000_000;
const MIN = 60_000;
const s = (min: number, roi: number) => ({ t: T0 + min * MIN, roi });

async function runTests() {
  console.log('🧪 Starting ExitRule Unit Tests...');
  const R = DEFAULT_EXIT_RULE;

  // ── Test 1 - Take profit reached first wins ─────────────────────────
  let r = evaluateExitRule([s(0, 0), s(15, 60), s(30, -40)], R, T0);
  assert.strictEqual(r.outcome, 'TP', 'Test 1: +60% at 15m before -40% at 30m is a TP');
  assert.strictEqual(r.roi, R.takeProfitPct, 'Test 1: realised ROI is the TP level');
  assert.strictEqual(r.heldMs, 15 * MIN, 'Test 1: held time is time-to-TP');
  console.log('✅ Test 1 - Take profit before stop loss → TP');

  // ── Test 2 - Stop loss reached first LOSES ──────────────────────────
  // THE case the old definition got wrong: peak (+60%) is above zero, so
  // "peak > 0" called it a win. A first-touch rule calls it a loss.
  r = evaluateExitRule([s(0, 0), s(15, -40), s(30, 60)], R, T0);
  assert.strictEqual(r.outcome, 'SL', 'Test 2: -40% at 15m before +60% at 30m is a LOSS');
  assert.strictEqual(r.roi, R.stopLossPct, 'Test 2: realised ROI is the SL level');
  console.log('✅ Test 2 - Stop loss before take profit → SL (not a "peak > 0" win)');

  // ── Test 3 - A level crossed BETWEEN samples is not promoted ──────
  // The tracker samples every 15 min, so a spike that lives and dies inside one
  // interval is invisible. `maxRoi` cannot rescue it: it is the peak over the
  // token's whole life, not over the horizon, and using it promoted a +50%
  // print that happened AFTER the hour into a "TP inside the hour". The scorer
  // therefore reads the sampled path only and stays conservative.
  r = evaluateExitRule([s(0, 0), s(15, 5), s(30, 8)], R, T0);
  assert.strictEqual(r.outcome, 'TIME_WIN', 'Test 3: no sampled level → time exit, never a promoted TP');
  assert.strictEqual(r.roi, 8, 'Test 3: the time exit uses the last sampled ROI');
  console.log('✅ Test 3 - A between-samples level is never promoted to TP');

  // ── Test 4 - The horizon runs from the SIGNAL, not the first sample ─
  // The signal can precede the first observation (the seed sample is written
  // when the doc is created, the first tracker cycle lands up to 15 min later).
  r = evaluateExitRule([s(10, -50)], R, T0);
  assert.strictEqual(r.outcome, 'SL', 'Test 4: a sample inside the horizon is evaluated');
  assert.strictEqual(r.heldMs, 10 * MIN, 'Test 4: held time counts from the signal time');
  console.log('✅ Test 4 - The horizon is measured from the signal timestamp');

  // ── Test 5 - Nothing touched, positive last print → time win ────────
  r = evaluateExitRule([s(0, 0), s(15, 5), s(30, 12)], R, T0);
  assert.strictEqual(r.outcome, 'TIME_WIN', 'Test 5: positive time exit is a win');
  assert.strictEqual(r.roi, 12, 'Test 5: realised ROI is the last print');
  console.log('✅ Test 5 - Neither level touched with a positive close → TIME_WIN');

  // ── Test 6 - Nothing touched, negative last print → time loss ───────
  r = evaluateExitRule([s(0, 0), s(15, -5), s(30, -12)], R, T0);
  assert.strictEqual(r.outcome, 'TIME_LOSS', 'Test 6: negative time exit is a loss');
  assert.strictEqual(r.roi, -12, 'Test 6: realised ROI is the last print');
  console.log('✅ Test 6 - Neither level touched with a negative close → TIME_LOSS');

  // ── Test 7 - No samples is NOT a win ────────────────────────────────
  // The old report silently counted tokens with no ROI as resolved winners in
  // some classes; here an unevaluable token is excluded, never awarded.
  assert.strictEqual(evaluateExitRule(undefined, R, T0).outcome, 'NO_DATA', 'Test 7: undefined samples');
  assert.strictEqual(evaluateExitRule([], R, T0).outcome, 'NO_DATA', 'Test 7: empty samples');
  console.log('✅ Test 7 - No samples → NO_DATA (never counted as a win)');

  // ── Test 8 - Samples entirely after the horizon give no verdict ────
  r = evaluateExitRule([s(120, 90), s(135, 80)], R, T0);
  assert.strictEqual(r.outcome, 'NO_DATA', 'Test 8: a 120-min sample is outside the 60-min horizon');
  console.log('✅ Test 8 - Samples outside the horizon give no verdict');

  // ── Test 8a - An OPEN position is not a loss ───────────────────────
  // The seed sample sits at exactly 0%, and 0 > 0 is false, so without the
  // open-position guard every freshly-signalled token scored as a time loss.
  r = evaluateExitRule([s(0, 0), s(15, 5)], R, T0, T0 + 20 * MIN);
  assert.strictEqual(r.outcome, 'NO_DATA', 'Test 8a: 20 min into a 60-min horizon is still open');
  // ...but a TP/SL resolves immediately, without waiting for the horizon.
  r = evaluateExitRule([s(0, 0), s(15, -40)], R, T0, T0 + 20 * MIN);
  assert.strictEqual(r.outcome, 'SL', 'Test 8a: a stop loss closes the trade immediately');
  console.log('✅ Test 8a - An open position is NO_DATA, but a touched level still closes it');

  // ── Test 8b - A flat close is a LOSS, not a win ────────────────────
  // "win" is strictly roi > 0. A token that ends exactly at entry did not make
  // money, and counting it as a win is how win rates get inflated.
  r = evaluateExitRule([s(0, 0), s(30, 0)], R, T0);
  assert.strictEqual(r.outcome, 'TIME_LOSS', 'Test 8b: roi exactly 0 is not a win');
  console.log('✅ Test 8b - A flat close counts as a loss');

  // ── Test 9 - Out-of-order samples are sorted, not trusted ───────────
  r = evaluateExitRule([s(30, 60), s(0, 0), s(15, -40)], R, T0);
  assert.strictEqual(r.outcome, 'SL', 'Test 9: ordering comes from t, not array order');
  console.log('✅ Test 9 - The path is sorted by timestamp before evaluation');

  // ── Test 10 - The rule is versioned ────────────────────────────────
  r = evaluateExitRule([s(0, 0), s(15, 60)], R, T0);
  assert.strictEqual(r.version, EXIT_RULE_VERSION, 'Test 10: results carry the rule version');
  console.log(`✅ Test 10 - Results are tagged with the rule version (${EXIT_RULE_VERSION})`);

  // ── Test 11 - The summary excludes NO_DATA from the denominator ────
  const summary = summarizeExitRule([
    { exit: { outcome: 'TP' } as any },
    { exit: { outcome: 'TIME_WIN' } as any },
    { exit: { outcome: 'TIME_LOSS' } as any },
    { exit: { outcome: 'SL' } as any },
    { exit: { outcome: 'NO_DATA' } as any },
    {}, // no exit at all
  ]);
  assert.strictEqual(summary.n, 4, 'Test 11: only decidable outcomes count');
  assert.strictEqual(summary.wins, 2, 'Test 11: TP and TIME_WIN are the wins');
  assert.strictEqual(summary.losses, 2, 'Test 11: SL and TIME_LOSS are the losses');
  assert.strictEqual(summary.wr, 50, 'Test 11: WR is 2/4');
  console.log('✅ Test 11 - The summary never inflates its sample with NO_DATA');

  // ── Test 12 - An empty sample reports "no samples yet", not 0% ──────
  const emptySummary = summarizeExitRule([]);
  assert.strictEqual(emptySummary.n, 0, 'Test 12: nothing decidable');
  assert.strictEqual(emptySummary.wr, null, 'Test 12: WR is null, never a fabricated 0%');
  console.log('✅ Test 12 - An empty sample yields null WR, not 0%');

  console.log('\n🎉 ALL ExitRule TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
