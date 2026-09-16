import assert from 'assert';
import {
  describePm2App,
  isOneShotCron,
  cronLabel,
  formatDuration,
  verdictEmoji,
  formatSweepCounts,
  Pm2AppLike,
} from '../../bot/processStatus';

/**
 * Tests the panel's process logic only: no PM2, no fs.
 *
 * The behaviour that matters is the distinction between the two kinds of job. The
 * bug being fixed is a line that is ALWAYS red (a one-shot cron sitting `stopped`
 * between passes) — and the trap is over-correcting it into a line that is always
 * green, which would hide a pass that actually failed. Every case below is a state
 * observed on this host, including the `exit_code=1 → stopped` one verified live
 * on 2026-09-15.
 */
const NOW = 1_800_000_000_000;

/** The real sweep, as `pm2 jlist` reports it between passes. */
function sweepApp(overrides: Partial<NonNullable<Pm2AppLike['pm2_env']>> = {}): Pm2AppLike {
  return {
    name: 'fomo-identity-sweep',
    pm2_env: {
      status: 'stopped',
      exit_code: 0,
      restart_time: 0,
      cron_restart: '40 4 * * *',
      autorestart: false,
      pm_uptime: NOW - 9 * 3600 * 1000 - 38 * 60 * 1000,
      ...overrides,
    },
  };
}

/** The real long-running app, as `pm2 jlist` reports it. */
function liveApp(overrides: Partial<NonNullable<Pm2AppLike['pm2_env']>> = {}): Pm2AppLike {
  return {
    name: 'pulse-fomo',
    pm2_env: { status: 'online', exit_code: 0, restart_time: 29, pm_uptime: NOW - 2 * 3600 * 1000, ...overrides },
  };
}

async function runTests() {
  console.log('🧪 Starting ProcessStatus Unit Tests...');

  // ── Test 1 - The bug: a finished cron pass is not an outage ───────────────
  let line = describePm2App(sweepApp(), NOW);
  assert.strictEqual(line.emoji, '🟢', 'Test 1: a finished pass with exit 0 is green');
  assert.ok(line.detail.includes('04:40'), 'Test 1: the schedule is shown as a clock time');
  assert.ok(line.detail.includes('9h 38m'), 'Test 1: the age of the last pass is shown');
  console.log('✅ Test 1 - Un cron de una pasada terminado en exit 0 sale 🟢, no 🔴');

  // ── Test 2 - ...but a FAILED pass must be red, and say so ─────────────────
  // Verified live: PM2 reports this exact pair (stopped + exit_code=1), identical
  // to the healthy resting state above. Only the exit code tells them apart.
  line = describePm2App(sweepApp({ exit_code: 1 }), NOW);
  assert.strictEqual(line.emoji, '🔴', 'Test 2: a failed pass is red');
  assert.ok(line.detail.includes('FALLÓ'), 'Test 2: the line says the pass failed');
  assert.ok(line.detail.includes('exit `1`'), 'Test 2: the exit code is shown');
  console.log('✅ Test 2 - Una pasada fallida sale 🔴 y dice el exit code');

  // ── Test 3 - Never ran is neither green nor red ───────────────────────────
  // Fresh registration: `pm2 start --only <job>` before the cron mark arrives.
  line = describePm2App(sweepApp({ exit_code: null, pm_uptime: undefined }), NOW);
  assert.strictEqual(line.emoji, '⚪', 'Test 3: a job that never ran is neutral');
  assert.ok(line.detail.includes('todavía no ha corrido'), 'Test 3: it says it has not run');
  console.log('✅ Test 3 - Registrado sin haber corrido nunca: ⚪, no 🟢');

  // ── Test 4 - Mid-pass is not a verdict ────────────────────────────────────
  line = describePm2App(sweepApp({ status: 'online' }), NOW);
  assert.strictEqual(line.emoji, '⏳', 'Test 4: a running pass is pending, not healthy');
  assert.ok(line.detail.includes('corriendo ahora'), 'Test 4: it says it is running');
  console.log('✅ Test 4 - Mientras corre, ⏳ (ni 🟢 ni 🔴)');

  // ── Test 5 - Long-running apps keep the old, correct rule ─────────────────
  line = describePm2App(liveApp(), NOW);
  assert.strictEqual(line.emoji, '🟢', 'Test 5: an online app is green');
  assert.ok(line.detail.includes('2h 0m'), 'Test 5: uptime is shown');
  assert.ok(line.detail.includes('29'), 'Test 5: restarts are shown');
  line = describePm2App(liveApp({ status: 'errored', exit_code: 137 }), NOW);
  assert.strictEqual(line.emoji, '🔴', 'Test 5: a down app is red');
  assert.ok(line.detail.includes('137'), 'Test 5: its last exit code is shown');
  console.log('✅ Test 5 - Las apps de larga duración siguen juzgándose por online/offline');

  // ── Test 6 - `cron_restart` alone does not make a job one-shot ────────────
  // A long-running app that PM2 merely restarts on a schedule comes back by
  // itself, so being stopped IS a fault for it and must stay red.
  assert.strictEqual(isOneShotCron({ pm2_env: { cron_restart: '0 5 * * *', autorestart: true } }), false, 'Test 6: autorestart wins');
  assert.strictEqual(isOneShotCron({ pm2_env: { cron_restart: '0 5 * * *' } }), false, 'Test 6: missing autorestart is not one-shot');
  assert.strictEqual(isOneShotCron({ pm2_env: { autorestart: false } }), false, 'Test 6: no cron means no one-shot');
  assert.strictEqual(isOneShotCron({ pm2_env: { cron_restart: '0 5 * * *', autorestart: false } }), true, 'Test 6: both flags → one-shot');
  line = describePm2App({ name: 'x', pm2_env: { status: 'stopped', cron_restart: '0 5 * * *', autorestart: true } }, NOW);
  assert.strictEqual(line.emoji, '🔴', 'Test 6: a restartable scheduled app that is stopped is red');
  console.log('✅ Test 6 - Sólo cron + autorestart:false cuenta como job de una pasada');

  // ── Test 7 - The schedule is translated only when it is unambiguous ───────
  assert.strictEqual(cronLabel('40 4 * * *'), '04:40', 'Test 7: daily → HH:MM');
  assert.strictEqual(cronLabel('5 0 * * *'), '00:05', 'Test 7: single digits are padded');
  assert.strictEqual(cronLabel('*/30 * * * *'), 'cada 30 min', 'Test 7: a step is described');
  assert.strictEqual(cronLabel('0 5 * * 1'), '0 5 * * 1', 'Test 7: a day-of-week is echoed, not guessed');
  assert.strictEqual(cronLabel('0 0 1 * *'), '0 0 1 * *', 'Test 7: a day-of-month is echoed');
  assert.strictEqual(cronLabel('not a cron'), 'not a cron', 'Test 7: garbage is echoed');
  assert.strictEqual(cronLabel(null), null, 'Test 7: no expression → no label');
  console.log('✅ Test 7 - La expresión se traduce sólo cuando es inequívoca');

  // ── Test 8 - Durations read like an operator expects ──────────────────────
  assert.strictEqual(formatDuration(0), '0s', 'Test 8: 0');
  assert.strictEqual(formatDuration(45_000), '45s', 'Test 8: seconds');
  assert.strictEqual(formatDuration(12 * 60_000), '12m', 'Test 8: minutes');
  assert.strictEqual(formatDuration(9 * 3600_000 + 38 * 60_000), '9h 38m', 'Test 8: hours + minutes');
  assert.strictEqual(formatDuration(3 * 86400_000 + 4 * 3600_000), '3d 4h', 'Test 8: days');
  assert.strictEqual(formatDuration(-5), '0s', 'Test 8: a clock skew never prints a negative');
  console.log('✅ Test 8 - Las duraciones se formatean en s/m/h/d');

  // ── Test 9 - One severity mapping for every verdict-based line ────────────
  assert.strictEqual(verdictEmoji('healthy'), '🟢', 'Test 9: healthy');
  assert.strictEqual(verdictEmoji('warn'), '🟡', 'Test 9: warn');
  assert.strictEqual(verdictEmoji('unhealthy'), '🔴', 'Test 9: unhealthy');
  assert.strictEqual(verdictEmoji('unknown'), '⚪', 'Test 9: unknown is not green');
  console.log('✅ Test 9 - Veredicto → color, en un solo sitio');

  // ── Test 10 - The sweep counts show what needs a decision ─────────────────
  let counts = formatSweepCounts({ resolved: 303, created: 25, revalidated: 274 });
  assert.ok(counts.includes('303 resueltos') && counts.includes('25 altas'), 'Test 10: base counts');
  assert.ok(!counts.includes('rotadas'), 'Test 10: zero rotations are omitted');
  assert.ok(!counts.includes('drift'), 'Test 10: zero drift is omitted');

  counts = formatSweepCounts({ resolved: 1, rotated: 2, drift: 3, handleRecycled: 1, workSetDropped: 4 });
  assert.ok(counts.includes('2 rotadas'), 'Test 10: rotations are visible but unmarked');
  assert.ok(counts.includes('⚠️ 3 drift'), 'Test 10: drift carries a warning');
  assert.ok(counts.includes('🔴 1 reciclados'), 'Test 10: recycling carries the loudest mark');
  assert.ok(counts.includes('4 fuera del work set'), 'Test 10: the cap is reported');
  console.log('✅ Test 10 - Los contadores del barrido marcan lo que necesita decisión');

  // ── Test 11 - A malformed app never crashes the panel ─────────────────────
  line = describePm2App({}, NOW);
  assert.strictEqual(line.emoji, '🔴', 'Test 11: an app with no pm2_env is red, not an exception');
  assert.strictEqual(line.name, '?', 'Test 11: an unnamed app gets a placeholder');
  assert.strictEqual(describePm2App({ pm2_env: {} }, NOW).emoji, '🔴', 'Test 11: an unknown status is red');
  console.log('✅ Test 11 - Una app incompleta no rompe el panel');

  console.log('\n🎉 ALL ProcessStatus TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ TESTS FAILED:', err.message);
  process.exit(1);
});
