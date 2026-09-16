import assert from 'assert';
import { evaluateIdentitySweep, parseSweepState, IdentitySweepSnapshot } from '../../engines/fomo/IdentitySweepHealth';

/**
 * Tests the pure evaluator and parser only: no cron, no Telegram, no filesystem.
 * Thresholds are exercised far from the boundaries so the assertions survive
 * tuning of the constants.
 */
async function runTests() {
  console.log('🧪 Starting IdentitySweepHealth Unit Tests...');

  const now = Date.now();
  const STALE = 26 * 60 * 60 * 1000;
  const HOUR = 60 * 60 * 1000;

  const state = (over: Partial<IdentitySweepSnapshot> = {}): IdentitySweepSnapshot => ({
    kind: 'ok',
    lastRunAtMs: now - 30 * 60 * 1000, // ran 30 min ago
    ok: true,
    resolved: 303,
    created: 25,
    ...over,
  });

  // ── Test 1 - THE INCIDENT: it never ran ────────────────────────────────
  // A cron that silently stops firing leaves nothing behind. The state file is
  // only ever written by the job itself, so its absence means the job has never
  // completed a pass — that must not read as "no news is good news".
  let v = evaluateIdentitySweep({ kind: 'missing' }, now, STALE);
  assert.strictEqual(v.status, 'unhealthy', 'Test 1: a missing state file is an outage');
  assert.ok(v.reason.includes('NO EXISTE'), 'Test 1: the reason says the file is absent');
  console.log('✅ Test 1 - A missing state file means the sweep never ran');

  // ── Test 2 - THE PM2 BLIND SPOT: it ran and FAILED, recently ───────────
  // exit_code=1 leaves the process in `stopped`, same as success, so the state
  // file's own verdict is the only place this is visible. A fresh lastRunAt must
  // NOT be read as healthy.
  v = evaluateIdentitySweep(
    state({ ok: false, reason: 'FATAL', error: 'Could not find Chrome (ver. 148.0.7778.97)' }),
    now,
    STALE
  );
  assert.strictEqual(v.status, 'unhealthy', 'Test 2: a recent FAILED pass is unhealthy');
  assert.ok(v.reason.includes('FALLÓ'), 'Test 2: the reason says the pass failed');
  assert.ok(v.reason.includes('FATAL'), 'Test 2: the reason carries the machine reason');
  assert.ok(v.reason.includes('Could not find Chrome'), 'Test 2: the reason carries the error');
  console.log('✅ Test 2 - A recent failed pass is reported as a failure, not as freshness');

  // ── Test 3 - A revoked session must carry its fix ──────────────────────
  v = evaluateIdentitySweep(state({ ok: false, reason: 'NO_FRESH_TOKEN' }), now, STALE);
  assert.strictEqual(v.status, 'unhealthy', 'Test 3: a token failure is unhealthy');
  assert.ok(
    v.reason.includes('re-exportar fomo_scraper_cookies.json'),
    'Test 3: the reason tells the operator exactly what to do'
  );
  console.log('✅ Test 3 - A revoked Privy session comes with the remediation');

  // ── Test 4 - Stale: the job stopped running ─────────────────────────────
  v = evaluateIdentitySweep(state({ lastRunAtMs: now - STALE - 3 * HOUR }), now, STALE);
  assert.strictEqual(v.status, 'unhealthy', 'Test 4: an old pass is unhealthy');
  assert.ok(v.reason.includes('no completa una pasada'), 'Test 4: the reason says it stopped running');
  console.log('✅ Test 4 - A stale state means the daily cron stopped firing');

  // ── Test 5 - Just under the threshold is healthy ───────────────────────
  v = evaluateIdentitySweep(state({ lastRunAtMs: now - STALE + 10 * 60 * 1000 }), now, STALE);
  assert.strictEqual(v.status, 'healthy', 'Test 5: within the freshness budget passes');
  console.log('✅ Test 5 - Within the budget is healthy');

  // ── Test 6 - Failure wins over staleness ───────────────────────────────
  // Both are true at once; the failure is the cause and the age is the symptom,
  // so the cause gets reported (with the age still visible).
  v = evaluateIdentitySweep(state({ ok: false, reason: 'FATAL', lastRunAtMs: now - STALE - HOUR }), now, STALE);
  assert.strictEqual(v.status, 'unhealthy', 'Test 6: still unhealthy');
  assert.ok(v.reason.includes('FALLÓ'), 'Test 6: the failure is named, not just staleness');
  assert.ok(v.reason.includes('hace'), 'Test 6: the age is still reported');
  console.log('✅ Test 6 - A failure is reported as the cause even when also stale');

  // ── Test 7 - Healthy, with the counts for diagnosis ────────────────────
  v = evaluateIdentitySweep(state(), now, STALE);
  assert.strictEqual(v.status, 'healthy', 'Test 7: a recent successful pass is healthy');
  assert.ok(v.reason.includes('303'), 'Test 7: the resolved count is surfaced');
  console.log('✅ Test 7 - A recent successful pass is healthy and reports its counts');

  // ── Test 8 - The work set being full is a WARNING, not an outage ───────
  // The sweep is still running; what stopped is the growth of the scraper's
  // coverage — silent unless someone raises the cap.
  v = evaluateIdentitySweep(state({ workSetDropped: 12 }), now, STALE);
  assert.strictEqual(v.status, 'warn', 'Test 8: a full work set is a warning');
  assert.ok(v.reason.includes('12'), 'Test 8: the reason says how many handles were left out');
  assert.strictEqual(v.workSetDropped, 12, 'Test 8: the dropped count is surfaced');
  console.log('✅ Test 8 - A saturated work set warns without pretending to be an outage');

  // ── Test 9 - Unreadable state is an outage, never a silent healthy ─────
  v = evaluateIdentitySweep({ kind: 'unreadable', parseError: 'boom' }, now, STALE);
  assert.strictEqual(v.status, 'unhealthy', 'Test 9: unreadable state is unhealthy');
  assert.ok(v.reason.includes('boom'), 'Test 9: the reason carries the parse error');
  console.log('✅ Test 9 - An unreadable state file is unhealthy');

  // ── Test 10 - Parser: a real state round-trips ─────────────────────────
  const raw = JSON.stringify({
    lastRunAt: new Date(now - 10 * 60 * 1000).toISOString(),
    ok: true,
    durationMs: 554000,
    tokenExp: new Date(now + HOUR).toISOString(),
    leaderboard: 150,
    resolved: 303,
    created: 25,
    revalidated: 274,
    unresolved: 34,
    workSetDropped: 3,
  });
  const parsed = parseSweepState(raw);
  assert.ok(parsed, 'Test 10: a real state parses');
  assert.strictEqual(parsed!.kind, 'ok', 'Test 10: it is a readable state');
  assert.strictEqual(parsed!.ok, true, 'Test 10: ok survives');
  assert.strictEqual(parsed!.resolved, 303, 'Test 10: resolved survives');
  assert.strictEqual(parsed!.created, 25, 'Test 10: created survives');
  assert.strictEqual(parsed!.workSetDropped, 3, 'Test 10: the cap signal survives');
  assert.strictEqual(parsed!.lastRunAtMs, now - 10 * 60 * 1000, 'Test 10: lastRunAt survives');
  console.log('✅ Test 10 - A real state file round-trips');

  // ── Test 11 - Garbage is rejected, NOT read as a healthy run ───────────
  // `{}` is the dangerous one: it would look like a run with no failures and no
  // timestamp — and a mtime fallback would have made it look fresh, too.
  for (const bad of [null, undefined, '', 'not json', '[]', '"ok"', '42']) {
    assert.strictEqual(parseSweepState(bad as unknown), null, `Test 11: garbage must not parse (${String(bad)})`);
  }
  const empty = parseSweepState('{}');
  assert.ok(empty, 'Test 11: {} is a readable-but-empty state');
  v = evaluateIdentitySweep(empty!, now, STALE);
  assert.strictEqual(v.status, 'unhealthy', 'Test 11: a state with no lastRunAt is unhealthy');
  console.log('✅ Test 11 - A truncated state is rejected instead of read as healthy');

  // ── Test 12 - A state predating the work-set field degrades cleanly ─────
  // Older state files have no workSetDropped; that must not become a warning.
  const older = parseSweepState(JSON.stringify({ lastRunAt: new Date(now).toISOString(), ok: true }));
  assert.strictEqual(older!.workSetDropped, 0, 'Test 12: a missing cap field defaults to 0');
  v = evaluateIdentitySweep(older!, now, STALE);
  assert.strictEqual(v.status, 'healthy', 'Test 12: an older state is healthy, not degraded');
  console.log('✅ Test 12 - Optional fields degrade instead of alarming');

  console.log('\n🎉 ALL IdentitySweepHealth TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(`❌ IdentitySweepHealth suite failed: ${err.message}`);
  process.exit(1);
});
