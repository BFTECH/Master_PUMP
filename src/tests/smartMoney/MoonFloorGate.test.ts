import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { config } from '../../shared/config';
import { ConvergenceDetector } from '../../engines/smartMoney/ConvergenceDetector';
import { logger } from '../../shared/logger';

logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

/**
 * The MOON_TOKEN floor gate is the mirror of the ceiling gates: it SUPPRESSES
 * (the alert is dropped) rather than relabelling. Relabelling would only move
 * the same losing trades into SMART_MONEY / CONVERGENCE and leave the product
 * unchanged, so what matters is (a) the threshold is configurable, (b) it is
 * placed on the EVIDENCED class so a demoted MOON cannot launder a sub-floor
 * token, and (c) the two report crons mirror it — otherwise the report would
 * measure a population the detector never emits.
 */
const SRC = (rel: string) =>
  fs.readFileSync(path.join(process.cwd(), 'src', rel), 'utf8');

async function runTests() {
  console.log('🧪 Starting MoonFloorGate Unit Tests...');

  // ── Test 1 - The floor is enabled by default and is a number ────────
  assert.strictEqual(typeof config.fomoMoonMinMc, 'number', 'Test 1: the floor is a number');
  assert.ok(config.fomoMoonMinMc > 0, `Test 1: enabled by default (got ${config.fomoMoonMinMc})`);
  console.log(`✅ Test 1 - Floor enabled by default ($${config.fomoMoonMinMc.toLocaleString()})`);

  // ── Test 2 - The floor stays strictly below the MOON ceiling ────────
  // floor >= ceiling would make MOON_TOKEN unreachable: a silent class outage
  // instead of a tightening.
  const MOON_CEILING = 55000; // isEarlyBondingCurve, ConvergenceDetector
  assert.ok(
    config.fomoMoonMinMc < MOON_CEILING,
    `Test 2: floor (${config.fomoMoonMinMc}) must be below the MOON ceiling (${MOON_CEILING})`
  );
  console.log('✅ Test 2 - A usable MOON_TOKEN band survives the floor');

  // ── Test 3 - A bad env value can never silently disable the gate ────
  // parseInt('abc') is NaN, and `mc < NaN` is false, which would let EVERY
  // token through. config must never surface NaN.
  assert.ok(!Number.isNaN(config.fomoMoonMinMc), 'Test 3: the floor is never NaN');
  console.log('✅ Test 3 - The floor can never be NaN');

  // ── Test 4 - The floor covers the worst measured band ───────────────
  // $5k-10k won 18.9% (n=180) vs 66.7% at $20k-35k (n=15). The cut only has
  // the measured effect if the floor is at least the top of the worst band.
  assert.ok(
    config.fomoMoonMinMc >= 10000,
    `Test 4: the floor must cover the $5k-10k band (18.9% WR), got ${config.fomoMoonMinMc}`
  );
  console.log('✅ Test 4 - The floor covers the worst measured band ($5k-10k)');

  // ── Test 5 - The gate reads config and is applied on the EVIDENCED class ──
  const detectorSrc = SRC('engines/smartMoney/ConvergenceDetector.ts');
  assert.ok(
    detectorSrc.includes('config.fomoMoonMinMc'),
    'Test 5: the gate must read the env-driven value, not a hard-coded literal'
  );
  assert.ok(
    detectorSrc.includes("evidence.signalClass === 'MOON_TOKEN'"),
    'Test 5: the gate must sit on the EVIDENCED class (pre MOON-cap) so a demoted MOON cannot launder a sub-floor token'
  );
  console.log('✅ Test 5 - Gate is env-driven and applied pre MOON-cap');

  // ── Test 6 - Both report crons mirror the same gate ─────────────────
  // The report is what the routing decision is read from; if it kept counting
  // the suppressed population, it would keep recommending MOON_TOKEN.
  const reportSrcs = ['workers/DailyClassReportCron.ts', 'workers/WeeklyClassReportCron.ts'];
  for (const rel of reportSrcs) {
    const src = SRC(rel);
    assert.ok(
      src.includes('config.fomoMoonMinMc'),
      `Test 6: ${rel} must apply the same floor as the detector`
    );
  }
  console.log('✅ Test 6 - Daily and weekly reports mirror the detector gate');

  // ── Test 7 - The threshold is documented as a suppressing gate ──────
  // Guards the intent: someone "fixing" it into a demotion would keep the
  // losing trades in the feed under a different label.
  const cfgSrc = SRC('shared/config.ts');
  assert.ok(
    cfgSrc.includes('fomoMoonMinMc'),
    'Test 7: the threshold must be documented in config.ts'
  );
  assert.ok(
    cfgSrc.includes('SUPPRESSES'),
    'Test 7: config must state that the gate suppresses rather than relabels'
  );
  console.log('✅ Test 7 - Config documents the suppress (not relabel) semantics');

  console.log('\n🎉 ALL MoonFloorGate TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
