/**
 * processStatus — pure helpers that turn raw health snapshots into the lines the
 * admin panel shows.
 *
 * WHY IT EXISTS (2026-09-16)
 * --------------------------
 * The panel painted every PM2 app with `status === 'online' ? '🟢' : '🔴'`. For the
 * daily identity sweep that is an ALWAYS-RED line: it is a one-shot job
 * (`cron_restart: '40 4 * * *'`, `autorestart: false`), so it is `stopped` for
 * 23 h of every day by design — and PM2 leaves it `stopped` after a FAILED pass
 * too (verified live: exit_code=1 → status=stopped). An indicator that is red in
 * both cases, always, carries no information and teaches the operator to ignore
 * it. This module replaces "is the process alive?" with the question that
 * actually matters per kind of job:
 *
 *   · a long-running app   → is it running NOW? (the old rule, which was right)
 *   · a one-shot cron job  → did its LAST pass succeed? (`exit_code`)
 *
 * HONESTY ABOUT TIME
 * ------------------
 * PM2 stores the last START time (`pm2_env.pm_uptime`) but NOT the exit time, so a
 * finished pass can only be reported as "arrancó hace X". Saying "terminó hace X"
 * would be a lie for a job whose pass lasts minutes (the sweep takes ~9 min), and
 * the whole point of this module is that the panel stops saying things it cannot
 * know. Where the real finish time is available elsewhere (the sweep writes it to
 * its own state file), the panel reads that file instead — see the identity sweep
 * section in pulseBot.ts.
 *
 * Pure on purpose: no PM2, no fs, no Redis, so it is unit-testable.
 */

/** The subset of `pm2 jlist` fields this module reads. */
export interface Pm2AppLike {
  name?: string;
  pm2_env?: {
    status?: string;
    /** Exit code of the last pass. `null`/absent = has not exited yet. */
    exit_code?: number | null;
    restart_time?: number;
    /** PM2 cron expression, e.g. `40 4 * * *`. */
    cron_restart?: string | null;
    autorestart?: boolean;
    /** Start time of the last run (epoch ms). */
    pm_uptime?: number;
  };
}

export interface ProcessLine {
  emoji: string;
  name: string;
  /** What the panel prints after the name. Never a field PM2 does not have. */
  detail: string;
}

/**
 * `45s` · `12m` · `9h 38m` · `3d 4h`. Rounds down, like the panel always did.
 */
export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) {
    const hrs = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    return `${hrs}h ${mins}m`;
  }
  return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
}

/**
 * A one-shot cron job is identified by BOTH flags, not one: `cron_restart` alone
 * also appears on long-running apps that PM2 merely restarts on a schedule, and a
 * job with `autorestart: true` comes back up by itself, so being stopped IS a
 * fault for it.
 */
export function isOneShotCron(app: Pm2AppLike): boolean {
  return !!app?.pm2_env?.cron_restart && app?.pm2_env?.autorestart === false;
}

/**
 * `40 4 * * *` → `04:40`. Only the daily form is translated; anything else
 * (ranges, steps, lists) is echoed verbatim rather than guessed at — a wrong
 * schedule in the panel is worse than a cryptic one.
 */
export function cronLabel(expr?: string | null): string | null {
  if (!expr || typeof expr !== 'string') return null;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, month, dow] = parts;
  const isNum = (v: string) => /^\d+$/.test(v);
  const isAny = (v: string) => v === '*';
  if (isNum(min) && isNum(hour) && isAny(dom) && isAny(month) && isAny(dow)) {
    return `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
  }
  if (/^\*\/\d+$/.test(min) && isAny(hour) && isAny(dom) && isAny(month) && isAny(dow)) {
    return `cada ${min.slice(2)} min`;
  }
  return expr;
}

/**
 * The panel line for one PM2 app.
 *
 * One-shot cron jobs are judged by the LAST PASS:
 *   ⏳ running now · ⚪ never ran · 🟢 last pass exited 0 · 🔴 last pass failed
 * Long-running apps keep the old rule (online/not), which was never the problem.
 */
export function describePm2App(app: Pm2AppLike, now: number): ProcessLine {
  const name = app?.name || '?';
  const env = app?.pm2_env || {};
  const status = env.status || 'unknown';
  const startedAgo =
    typeof env.pm_uptime === 'number' && Number.isFinite(env.pm_uptime)
      ? formatDuration(now - env.pm_uptime)
      : null;

  if (!isOneShotCron(app)) {
    if (status === 'online') {
      return { emoji: '🟢', name, detail: `uptime \`${startedAgo ?? '?'}\` | restarts \`${env.restart_time ?? 0}\`` };
    }
    // `errored` means PM2 gave up restarting it; plain `stopped` means something
    // stopped it (or it crashed past the retry budget and was not restarted).
    const tail = [
      `status \`${status}\``,
      env.exit_code !== undefined && env.exit_code !== null ? `last exit \`${env.exit_code}\`` : null,
      `restarts \`${env.restart_time ?? 0}\``,
    ]
      .filter(Boolean)
      .join(' | ');
    return { emoji: '🔴', name, detail: tail };
  }

  const cron = cronLabel(env.cron_restart);
  const prefix = cron ? `cron \`${cron}\`` : 'cron';

  // Mid-pass: it is neither healthy nor broken until it exits.
  if (status === 'online' || status === 'launching' || status === 'stopping') {
    return { emoji: '⏳', name, detail: `${prefix} | corriendo ahora (arrancó hace \`${startedAgo ?? '?'}\`)` };
  }

  // Registered but never exited: PM2 has no exit_code until the first exit. This
  // is the state that follows `pm2 start --only <job>` on a job whose cron mark
  // has not arrived yet — reporting it green would claim a pass that never ran.
  if (env.exit_code === undefined || env.exit_code === null) {
    return {
      emoji: '⚪',
      name,
      detail: `${prefix} | todavía no ha corrido desde que se registró`,
    };
  }

  const when = startedAgo ? ` (arrancó hace \`${startedAgo}\`)` : '';
  if (env.exit_code === 0) {
    return { emoji: '🟢', name, detail: `${prefix} | última pasada OK${when}` };
  }
  return { emoji: '🔴', name, detail: `${prefix} | la última pasada FALLÓ (exit \`${env.exit_code}\`)${when}` };
}

/** Severity → dot, shared by every verdict-based line so they never disagree. */
export function verdictEmoji(status: 'healthy' | 'warn' | 'unhealthy' | 'unknown'): string {
  if (status === 'healthy') return '🟢';
  if (status === 'warn') return '🟡';
  if (status === 'unhealthy') return '🔴';
  return '⚪';
}

/**
 * The counts a sweep verdict does not carry in its text. Drift and recycling get
 * their own markers because they are the two states that need a HUMAN decision:
 * the sweep refuses to rotate them by design, so they persist until someone acts.
 */
export function formatSweepCounts(counts: {
  resolved?: number;
  created?: number;
  revalidated?: number;
  rotated?: number;
  drift?: number;
  handleRecycled?: number;
  workSetDropped?: number;
}): string {
  const parts: string[] = [];
  if (counts.resolved !== undefined) parts.push(`${counts.resolved} resueltos`);
  if (counts.created !== undefined) parts.push(`${counts.created} altas`);
  if ((counts.rotated ?? 0) > 0) parts.push(`${counts.rotated} rotadas`);
  if ((counts.drift ?? 0) > 0) parts.push(`⚠️ ${counts.drift} drift`);
  if ((counts.handleRecycled ?? 0) > 0) parts.push(`🔴 ${counts.handleRecycled} reciclados`);
  if ((counts.workSetDropped ?? 0) > 0) parts.push(`⚠️ ${counts.workSetDropped} fuera del work set`);
  return parts.join(' · ');
}
