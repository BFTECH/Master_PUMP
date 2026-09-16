import assert from 'assert';
import { evaluateMonitorScope, SCOPE_STALE_MS, STARTUP_GRACE_MS } from '../../workers/MonitorScopeHealthCron';
import { parseScopeReport, encodeScopeReport, MonitorScopeReport } from '../../engines/fomo/MonitorScopeState';

/**
 * Tests the pure evaluator and parser only: no cron, no Telegram, no Redis.
 * Thresholds are exercised far from the boundaries so the assertions survive
 * tuning of the constants.
 */
async function runTests() {
  console.log('🧪 Starting MonitorScopeHealth Unit Tests...');

  const now = Date.now();
  const MIN = 10;
  const report = (over: Partial<MonitorScopeReport> = {}): MonitorScopeReport => ({
    scoped: 50,
    total: 727,
    pinned: 12,
    startedAtMs: now - 60 * 60 * 1000, // booted an hour ago → outside the grace
    atMs: now - 60 * 1000,             // published 1 min ago
    ...over,
  });

  // ── Test 1 - Never published is UNKNOWN, not an outage ─────────────
  // "no measurement" must not be reported as "zero wallets". Conflating them
  // either invents an outage or, in the other direction, hides a real one.
  let v = evaluateMonitorScope({ kind: 'missing' }, now, MIN);
  assert.strictEqual(v.status, 'unknown', 'Test 1: a missing report is unknown, not unhealthy');
  assert.strictEqual(v.scoped, null, 'Test 1: no scope number is invented');
  console.log('✅ Test 1 - A missing report is unknown, not reported as zero');

  // ── Test 2 - THE INCIDENT: index healthy, intersection empty ───────
  // The file was fine and the leaderboard watchdog was green, but the monitor
  // polled 0 wallets because the identity index had been emptied.
  v = evaluateMonitorScope({ kind: 'ok', report: report({ scoped: 0, total: 727 }) }, now, MIN);
  assert.strictEqual(v.status, 'unhealthy', 'Test 2: an empty scope is unhealthy');
  assert.ok(v.reason.includes('0 wallets'), 'Test 2: the reason states the empty scope');
  assert.ok(v.reason.includes('727'), 'Test 2: the reason includes the index size (the diagnosis)');
  console.log('✅ Test 2 - Empty scope with a healthy index is caught');

  // ── Test 3 - Below the minimum ────────────────────────────────────
  v = evaluateMonitorScope({ kind: 'ok', report: report({ scoped: 3, total: 727 }) }, now, MIN);
  assert.strictEqual(v.status, 'unhealthy', 'Test 3: below the minimum is unhealthy');
  assert.ok(v.reason.includes('mínimo'), 'Test 3: the reason names the minimum');
  console.log('✅ Test 3 - Below the minimum is unhealthy');

  // ── Test 4 - Exactly at the minimum is healthy ────────────────────
  // The floor is a minimum, not an exclusive bound.
  v = evaluateMonitorScope({ kind: 'ok', report: report({ scoped: MIN }) }, now, MIN);
  assert.strictEqual(v.status, 'healthy', 'Test 4: exactly the minimum passes');
  console.log('✅ Test 4 - Exactly the minimum is healthy');

  // ── Test 5 - Healthy ──────────────────────────────────────────────
  v = evaluateMonitorScope({ kind: 'ok', report: report({ scoped: 50 }) }, now, MIN);
  assert.strictEqual(v.status, 'healthy', 'Test 5: a full scope is healthy');
  assert.ok((v.ageMin ?? 99) < 5, 'Test 5: the report age is surfaced');
  console.log('✅ Test 5 - Full scope is healthy');

  // ── Test 6 - A stale report is an outage even if its numbers look fine ──
  // The monitor stopped resolving: its last snapshot describes the PAST, so the
  // count must not be presented as current.
  const stale = now - SCOPE_STALE_MS - 20 * 60 * 1000;
  v = evaluateMonitorScope({ kind: 'ok', report: report({ scoped: 50, atMs: stale }) }, now, MIN);
  assert.strictEqual(v.status, 'unhealthy', 'Test 6: a stale report is unhealthy');
  assert.ok(v.reason.includes('no resuelve su scope'), 'Test 6: the reason says the monitor went quiet');
  console.log('✅ Test 6 - A stale report is unhealthy even with a healthy count');

  // ── Test 7 - Staleness is evaluated BEFORE the count ──────────────
  // A stale report with scoped 0 must report the staleness (the cause), not the
  // count — otherwise the operator chases an empty scope that may be historical.
  v = evaluateMonitorScope({ kind: 'ok', report: report({ scoped: 0, atMs: stale }) }, now, MIN);
  assert.ok(v.reason.includes('no resuelve su scope'), 'Test 7: staleness wins over the count');
  console.log('✅ Test 7 - Staleness takes precedence over the count');

  // ── Test 8 - Startup grace: a low scope right after boot is unknown ──
  v = evaluateMonitorScope(
    { kind: 'ok', report: report({ scoped: 0, startedAtMs: now - 30 * 1000, atMs: now - 5 * 1000 }) },
    now,
    MIN
  );
  assert.strictEqual(v.status, 'unknown', 'Test 8: a warm-up window must not page anyone');
  assert.ok(v.reason.includes('calentando'), 'Test 8: the reason says it is still warming up');
  console.log('✅ Test 8 - Startup grace suppresses a deploy-time false alarm');

  // ── Test 9 - But the grace EXPIRES: a persistent empty scope still pages ──
  v = evaluateMonitorScope(
    { kind: 'ok', report: report({ scoped: 0, startedAtMs: now - STARTUP_GRACE_MS - 60 * 1000, atMs: now - 5 * 1000 }) },
    now,
    MIN
  );
  assert.strictEqual(v.status, 'unhealthy', 'Test 9: after the grace an empty scope is an outage');
  console.log('✅ Test 9 - The grace expires and the outage is reported');

  // ── Test 10 - Unreadable report is an outage, never a silent zero ────
  v = evaluateMonitorScope({ kind: 'unreadable', error: 'boom' }, now, MIN);
  assert.strictEqual(v.status, 'unhealthy', 'Test 10: an unreadable report is unhealthy');
  assert.ok(v.reason.includes('boom'), 'Test 10: the reason carries the error');
  console.log('✅ Test 10 - Unreadable report is unhealthy');

  // ── Test 11 - Parser round-trip ─────────────────────────────────────
  const r = report({ scoped: 19, total: 727, pinned: 12 });
  const parsed = parseScopeReport(encodeScopeReport(r));
  assert.ok(parsed, 'Test 11: a valid report parses');
  assert.strictEqual(parsed!.scoped, 19, 'Test 11: scoped survives');
  assert.strictEqual(parsed!.total, 727, 'Test 11: total survives');
  assert.strictEqual(parsed!.pinned, 12, 'Test 11: pinned survives');
  console.log('✅ Test 11 - Report round-trips through Redis');

  // ── Test 12 - A malformed payload is rejected, NOT read as scoped 0 ──
  // Reading garbage as 0 would fire a false "monitor is blind" alarm.
  for (const bad of [null, undefined, '', 'not json', '{}', '[]', '{"scoped":"many","total":1,"atMs":1}', '{"scoped":-5,"total":1,"atMs":1}']) {
    assert.strictEqual(
      parseScopeReport(bad as unknown),
      null,
      `Test 12: malformed payload must not parse (${String(bad)})`
    );
  }
  console.log('✅ Test 12 - Malformed payloads are rejected instead of read as zero');

  // ── Test 13 - pinned/startedAtMs degrade instead of invalidating ─────
  // Older payloads may predate these fields; that must not turn telemetry into
  // an outage.
  const degraded = parseScopeReport('{"scoped":50,"total":727,"atMs":1700000000000}');
  assert.ok(degraded, 'Test 13: a report without pinned/startedAtMs still parses');
  assert.strictEqual(degraded!.pinned, 0, 'Test 13: pinned defaults to 0');
  assert.strictEqual(degraded!.startedAtMs, 1700000000000, 'Test 13: startedAtMs defaults to atMs');
  console.log('✅ Test 13 - Optional fields degrade gracefully');

  console.log('\n🎉 ALL MonitorScopeHealth TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(`❌ MonitorScopeHealth suite failed: ${err.message}`);
  process.exit(1);
});
