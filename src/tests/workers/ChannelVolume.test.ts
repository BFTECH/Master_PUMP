import assert from 'assert';
import {
  dateKeyUTC,
  lastDateKeys,
  shouldRecordDay,
  summarizeVolume,
  evaluateVolumeHealth,
  evaluateWeekOverWeek,
  VOLUME_WINDOW_DAYS,
  DEAD_CHANNEL_DAYS,
} from '../../engines/fomo/ChannelVolume';

/**
 * The volume cut made "is the channel still publishing?" a question someone has
 * to be able to answer, and the failure mode is a SILENT channel — so the tests
 * focus on the difference between "no sends" and "no data", which is exactly the
 * mistake that would make a dead channel look unmeasured (or healthy).
 */
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 8, 15, 9, 0, 0); // 2026-09-15T09:00Z

const day = (offsetDays: number, free: number, pro: number) => ({
  dateKey: dateKeyUTC(NOW - offsetDays * DAY),
  free,
  pro,
});

async function runTests() {
  console.log('🧪 Starting ChannelVolume Unit Tests...');

  // ── Test 0 - The counter key is per channel and per UTC day ─────────
  // The volume baseline is read back from these keys at 08:50 UTC the next day,
  // so a wrong key shape silently reads as "no sends" forever.
  const { channelCounterKey } = require('../../engines/fomo/FomoAlertService');
  const probe = Date.UTC(2026, 8, 15, 23, 30, 0);
  assert.strictEqual(channelCounterKey('free', probe), 'pulse:channel:sent:free:2026-09-15', 'Test 0: free key');
  assert.strictEqual(channelCounterKey('pro', probe), 'pulse:channel:sent:pro:2026-09-15', 'Test 0: pro key');
  assert.notStrictEqual(channelCounterKey('free', probe), channelCounterKey('pro', probe), 'Test 0: channels never share a counter');
  console.log('✅ Test 0 - Counter keys are per channel and per UTC day');

  // ── Test 1 - Date keys are UTC and ordered oldest-first ─────────────
  const keys = lastDateKeys(3, NOW);
  assert.strictEqual(keys.length, 3, 'Test 1: three keys');
  assert.strictEqual(keys[2], '2026-09-15', 'Test 1: the last key is today (UTC)');
  assert.strictEqual(keys[0], '2026-09-13', 'Test 1: the first key is oldest');
  console.log('✅ Test 1 - Date keys are UTC, oldest first');

  // ── Test 1b - "Never counted" is NOT writable as zero ───────────────
  // Without the marker, a day the counters never saw is indistinguishable from a
  // day with genuinely zero sends, and the first run wrote six such days as 0 —
  // inventing a dead channel and poisoning the baseline.
  assert.strictEqual(shouldRecordDay('2026-09-10', null, '2026-09-15'), false, 'Test 1b: no marker → nothing recordable');
  assert.strictEqual(shouldRecordDay('2026-09-10', '2026-09-15', '2026-09-15'), false, 'Test 1b: before the marker → unrecorded');
  assert.strictEqual(shouldRecordDay('2026-09-15', '2026-09-15', '2026-09-15'), false, 'Test 1b: today is still in flight');
  assert.strictEqual(shouldRecordDay('2026-09-14', '2026-09-14', '2026-09-15'), true, 'Test 1b: a closed day after the marker IS recordable (a real zero)');
  console.log('✅ Test 1b - Only closed days after the counting marker are writable');

  // ── Test 2 - Missing days are MISSING, not zero ─────────────────────
  // A day with no row means the counter was never read; counting it as zero
  // sends would report a dead channel that was merely unmeasured.
  let s = summarizeVolume([day(0, 3, 10), day(2, 4, 12)], NOW);
  assert.strictEqual(s.recorded, 2, 'Test 2: only recorded days count');
  assert.strictEqual(s.free, 7, 'Test 2: totals only recorded sends');
  assert.strictEqual(s.freeZeroStreak, 0, 'Test 2: a missing day is not a zero-send day');
  console.log('✅ Test 2 - Unrecorded days are excluded, not treated as zero');

  // ── Test 3 - A real zero streak is detected ─────────────────────────
  s = summarizeVolume([day(0, 0, 5), day(1, 0, 4), day(2, 0, 6), day(3, 2, 9)], NOW);
  assert.strictEqual(s.freeZeroStreak, DEAD_CHANNEL_DAYS, 'Test 3: the streak counts consecutive zero days');
  assert.strictEqual(evaluateVolumeHealth(s).status, 'unhealthy', 'Test 3: a dead free channel is unhealthy');
  console.log('✅ Test 3 - Consecutive zero-send days are detected as unhealthy');

  // ── Test 4 - A busy channel is healthy ──────────────────────────────
  s = summarizeVolume([day(0, 2, 10), day(1, 0, 9), day(2, 3, 11)], NOW);
  assert.strictEqual(s.freeZeroStreak, 0, 'Test 4: recent day had sends');
  assert.strictEqual(evaluateVolumeHealth(s).status, 'healthy', 'Test 4: publishing is healthy');
  console.log('✅ Test 4 - A publishing channel is healthy even with quiet days');

  // ── Test 5 - No history at all is NOT an outage ─────────────────────
  // At deploy the counters start empty; paging on that would be a false alarm.
  s = summarizeVolume([], NOW);
  assert.strictEqual(s.recorded, 0, 'Test 5: nothing recorded');
  assert.strictEqual(s.freePerDay, null, 'Test 5: no fabricated average');
  assert.strictEqual(evaluateVolumeHealth(s).status, 'healthy', 'Test 5: an empty baseline is not an outage');
  console.log('✅ Test 5 - An empty baseline reports healthy, never a false outage');

  // ── Test 6 - Week-over-week needs a FULL pair of weeks ──────────────
  // Reporting a "change" off a partial window is how a 2-day sample becomes a
  // headline. Until 14 recorded days exist, there is no verdict.
  assert.strictEqual(evaluateWeekOverWeek([], NOW), null, 'Test 6: no history → no verdict');
  assert.strictEqual(
    evaluateWeekOverWeek([day(0, 2, 1), day(1, 2, 1)], NOW),
    null,
    'Test 6: a partial window yields no verdict'
  );
  const full = [
    day(0, 2, 1), day(1, 2, 1), day(2, 2, 1), day(3, 2, 1), day(4, 2, 1), day(5, 2, 1), day(6, 2, 1),
    day(7, 4, 1), day(8, 4, 1), day(9, 4, 1), day(10, 4, 1), day(11, 4, 1), day(12, 4, 1), day(13, 4, 1),
  ];
  const wow = evaluateWeekOverWeek(full, NOW);
  assert.ok(wow !== null, 'Test 6: two full weeks give a verdict');
  assert.strictEqual(Math.round(wow as number), -50, 'Test 6: 14 -> 28 sends is a -50% change');
  console.log('✅ Test 6 - Week-over-week is withheld until two full weeks exist');

  // ── Test 7 - A zero previous week never divides by zero ─────────────
  const zeroPrev = [
    day(0, 3, 1), day(1, 3, 1), day(2, 3, 1), day(3, 3, 1), day(4, 3, 1), day(5, 3, 1), day(6, 3, 1),
    day(7, 0, 1), day(8, 0, 1), day(9, 0, 1), day(10, 0, 1), day(11, 0, 1), day(12, 0, 1), day(13, 0, 1),
  ];
  assert.strictEqual(evaluateWeekOverWeek(zeroPrev, NOW), null, 'Test 7: no baseline → no percentage');
  console.log('✅ Test 7 - A zero previous week yields null instead of Infinity');

  console.log('\n🎉 ALL ChannelVolume TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
