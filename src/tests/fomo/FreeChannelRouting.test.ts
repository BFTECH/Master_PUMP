import assert from 'assert';
import { isFreeChannelClass } from '../../engines/fomo/FomoAlertService';
import { FomoSignalClass } from '../../engines/smartMoney/ConvergenceDetector';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

// Every class the classifier can emit (ConvergenceDetector#classifySignal).
const ALL_CLASSES: FomoSignalClass[] = [
  'SUPER_MOON',
  'MOON_TOKEN',
  'FOMO_SMART_MONEY',
  'CONVERGENCE',
  'SMART_MONEY',
  'FOMO',
];

// Decided on measured data 2026-09-15 (see config.ts): SUPER_MOON was dropped
// because it has never fired in 30 days / 1730 tokens, and FOMO was rejected as
// the highest-volume, least stable class — routing it to FREE would leave PRO
// with nothing exclusive to sell.
const SHOWCASE: FomoSignalClass[] = ['MOON_TOKEN', 'SMART_MONEY', 'FOMO_SMART_MONEY'];
const VIP_ONLY: FomoSignalClass[] = ['SUPER_MOON', 'FOMO', 'CONVERGENCE'];

async function runTests() {
  console.log('🧪 Starting FreeChannelRouting Unit Tests...');

  // ── Test 1 - The showcase set is routed to the free channel ─────────
  assert.deepStrictEqual(
    config.fomoFreeSignalClasses,
    SHOWCASE,
    'Test 1: the default free set is the three alpha classes'
  );
  for (const c of SHOWCASE) {
    assert.strictEqual(isFreeChannelClass(c), true, `Test 1: ${c} goes to FREE`);
  }
  for (const c of VIP_ONLY) {
    assert.strictEqual(isFreeChannelClass(c), false, `Test 1: ${c} stays VIP-only`);
  }
  console.log('✅ Test 1 - The three measured classes are shown in the free channel');

  // ── Test 1b - SUPER_MOON is NOT showcased (it has never fired) ───────
  // It was in the free set since the beginning and produced exactly 0 alerts in
  // 30 days, so it was showcasing nothing while occupying a slot.
  assert.strictEqual(
    isFreeChannelClass('SUPER_MOON'),
    false,
    'Test 1b: SUPER_MOON must not hold a free slot until it actually fires'
  );
  console.log('✅ Test 1b - SUPER_MOON no longer occupies a free slot');

  // ── Test 2 - Every configured name must be a REAL class ─────────────
  // A typo here would silently send NOTHING to the free channel (the funnel's
  // showcase would go dark without any error).
  for (const c of config.fomoFreeSignalClasses) {
    assert.ok(ALL_CLASSES.includes(c), `Test 2: "${c}" is not a class the classifier can emit`);
  }
  console.log('✅ Test 2 - Every configured class is a real classifier output');

  // ── Test 3 - The routing is total: every class is classified ────────
  // Guards the funnel invariant: FREE ⊆ ALL, and PRO receives ALL
  // (unconditionally, so PRO ⊇ FREE always holds).
  const freeCount = ALL_CLASSES.filter((c) => isFreeChannelClass(c)).length;
  assert.strictEqual(freeCount, SHOWCASE.length, 'Test 3: free gets exactly the showcase set, no more');
  assert.ok(freeCount < ALL_CLASSES.length, 'Test 3: VIP keeps something exclusive (PRO must not equal FREE)');
  console.log('✅ Test 3 - Free is a strict subset of the full feed (PRO stays a superset)');

  // ── Test 4 - No class / unknown class is never free-eligible ────────
  assert.strictEqual(isFreeChannelClass(undefined), false, 'Test 4: undefined is not free-eligible');
  assert.strictEqual(isFreeChannelClass('NOT_A_CLASS' as any), false, 'Test 4: unknown is not free-eligible');
  console.log('✅ Test 4 - Unknown classes are not free-eligible');

  // ── Test 5 - The set is a POLICY knob, re-tunable without a code change ──
  // This is what makes "which three" reversible in one line once per-class WR
  // is measured, instead of a rebuild.
  const original = config.fomoFreeSignalClasses;
  try {
    (config as any).fomoFreeSignalClasses = ['FOMO', 'CONVERGENCE'];
    assert.strictEqual(isFreeChannelClass('FOMO'), true, 'Test 5: the override takes effect');
    assert.strictEqual(isFreeChannelClass('SUPER_MOON'), false, 'Test 5: the old set no longer applies');
  } finally {
    (config as any).fomoFreeSignalClasses = original;
  }
  assert.deepStrictEqual(config.fomoFreeSignalClasses, SHOWCASE, 'Test 5: config restored');
  console.log('✅ Test 5 - The showcase set is reconfigurable via FOMO_FREE_CLASSES');

  console.log('\n🎉 ALL FreeChannelRouting TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
