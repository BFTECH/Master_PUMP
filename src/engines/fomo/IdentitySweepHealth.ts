/**
 * IdentitySweepHealth — pure evaluation of the identity sweep's state file
 * (fomo_identity_sweep_state.json, written by scripts/fomo-identity-sweep.js).
 *
 * WHY IT EXISTS
 * -------------
 * The sweep is the safety net of the identity index: it is the only thing that
 * discovers new fomo.family handles and revalidates the old ones, and the index
 * feeds `hasAuthorityBuyer` in the MOON_TOKEN classifier. On 2026-09-15 the index
 * was emptied and the channel went mute with every existing watchdog green, so
 * "the safety net stopped working" deserves its own alarm.
 *
 * The job is a daily PM2 cron (04:40 UTC) whose failure mode is INVISIBLE: with
 * `autorestart: false`, a run that exits 1 leaves the process in `stopped` —
 * exactly the state a successful run leaves — so nothing in `pm2 list` shows the
 * difference (verified live: exit_code=1 → status=stopped). Without this check
 * the only trace is an `exit_code` field nobody reads.
 *
 * The state file already carries the verdict of the last pass (`ok`, `reason`,
 * `error`), so this evaluator does not infer failure from the clock alone: a run
 * that failed 10 minutes ago is reported as a failure, not as "ran recently".
 */

export interface IdentitySweepSnapshot {
  kind: 'ok' | 'missing' | 'unreadable';
  lastRunAtMs?: number;
  /** Verdict of the last pass. */
  ok?: boolean;
  /** Machine reason for a failed pass: FATAL, NO_FRESH_TOKEN, LEADERBOARD_*. */
  reason?: string;
  error?: string;
  resolved?: number;
  created?: number;
  revalidated?: number;
  /** Wallets the sweep rotated (same person, new wallet) on the last pass. */
  rotated?: number;
  /** Skipped handles where FOMO answered a DIFFERENT wallet than the index holds. */
  drift?: number;
  /** Of those, the ones with positive proof the handle is someone else's (userId mismatch). */
  handleRecycled?: number;
  /** Handles the work-set cap refused to add on the last pass. */
  workSetDropped?: number;
  parseError?: string;
}

/**
 * Which fault produced the verdict. The status decides the severity; the kind
 * decides WHAT the alert says — a recycled handle is not "the sweep is down",
 * and telling the operator it is would send them to look at the wrong thing.
 */
export type IdentitySweepVerdictKind =
  | 'healthy'
  | 'missing'
  | 'unreadable'
  | 'failed'
  | 'stale'
  | 'recycled'
  | 'drift'
  | 'cap';

export interface IdentitySweepVerdict {
  status: 'healthy' | 'warn' | 'unhealthy';
  kind: IdentitySweepVerdictKind;
  reason: string;
  ageMin: number | null;
  workSetDropped: number;
}

/** Long errors (Chromium traces) must not become a wall of text in Telegram. */
function clip(text: unknown, max = 200): string {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function ageMinutes(now: number, ms: number): number {
  return Math.max(0, Math.round((now - ms) / 60000));
}

/**
 * Parses the state file's JSON. Returns null for anything that is not a JSON
 * object, so a torn or corrupted file is reported as unreadable rather than
 * silently read as "no failures" (`{}` would otherwise look like a healthy run
 * with no timestamp).
 */
export function parseSweepState(raw: unknown): IdentitySweepSnapshot | null {
  if (typeof raw !== 'string') return null;
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const lastRunMs = parsed.lastRunAt ? Date.parse(parsed.lastRunAt) : NaN;
  return {
    kind: 'ok',
    lastRunAtMs: Number.isFinite(lastRunMs) ? lastRunMs : undefined,
    // Absent `ok` means the file predates this field: treat it as "we cannot
    // claim it failed" and let the freshness rule carry the verdict.
    ok: typeof parsed.ok === 'boolean' ? parsed.ok : undefined,
    reason: parsed.reason ? String(parsed.reason) : undefined,
    error: parsed.error ? String(parsed.error) : undefined,
    resolved: Number.isFinite(parsed.resolved) ? Number(parsed.resolved) : undefined,
    created: Number.isFinite(parsed.created) ? Number(parsed.created) : undefined,
    revalidated: Number.isFinite(parsed.revalidated) ? Number(parsed.revalidated) : undefined,
    rotated: Number.isFinite(parsed.rotated) ? Number(parsed.rotated) : 0,
    // Absent in states written before this check existed → 0, so an old file is
    // never read as "there was drift" just because the field is missing.
    drift: Number.isFinite(parsed.drift) ? Number(parsed.drift) : 0,
    handleRecycled: Number.isFinite(parsed.handleRecycled) ? Number(parsed.handleRecycled) : 0,
    workSetDropped: Number.isFinite(parsed.workSetDropped) ? Number(parsed.workSetDropped) : 0,
  };
}

const ACTIONABLE: Record<string, string> = {
  NO_FRESH_TOKEN:
    'la sesión Privy no renovó — re-exportar fomo_scraper_cookies.json + fomo_scraper_localstorage.json',
  FATAL: 'la corrida se cayó antes de terminar (ver el error)',
};

/**
 * Pure evaluation, so the thresholds are unit-testable without cron, Telegram or
 * the filesystem.
 *
 * A failed pass is reported BEFORE staleness: both can be true at once, and the
 * failure is the specific cause while "it has not run in a while" is the symptom
 * of it. The run age is included either way, so staleness stays visible.
 */
export function evaluateIdentitySweep(
  state: IdentitySweepSnapshot,
  now: number,
  staleMs: number
): IdentitySweepVerdict {
  if (state.kind === 'missing') {
    return {
      status: 'unhealthy',
      kind: 'missing',
      reason:
        'el archivo de estado NO EXISTE — el barrido nunca completó una pasada ' +
        '(el archivo sólo lo escribe el propio job al terminar)',
      ageMin: null,
      workSetDropped: 0,
    };
  }

  if (state.kind === 'unreadable') {
    return {
      status: 'unhealthy',
      kind: 'unreadable',
      reason: `el estado del barrido no se puede parsear (${clip(state.parseError, 120)})`,
      ageMin: null,
      workSetDropped: 0,
    };
  }

  const dropped = state.workSetDropped ?? 0;
  const drift = state.drift ?? 0;
  const recycled = state.handleRecycled ?? 0;
  // No mtime fallback on purpose: the script writes the state with tmp+rename
  // (atomic), so a fresh mtime is NOT evidence of a fresh run — and falling back
  // to it would make a truncated `{}` file with a fresh mtime look healthy.
  const runMs = state.lastRunAtMs;

  if (state.ok === false) {
    const detail = state.error ? `: ${clip(state.error)}` : '';
    const hint = state.reason && ACTIONABLE[state.reason] ? ` (${ACTIONABLE[state.reason]})` : '';
    const age = runMs ? ` hace ${ageMinutes(now, runMs)} min` : '';
    return {
      status: 'unhealthy',
      kind: 'failed',
      reason: `la última pasada FALLÓ [${state.reason || 'sin motivo'}${detail}]${hint}${age}`,
      ageMin: runMs ? ageMinutes(now, runMs) : null,
      workSetDropped: dropped,
    };
  }

  if (!runMs) {
    return {
      status: 'unhealthy',
      kind: 'unreadable',
      reason: 'el estado existe pero no tiene un lastRunAt válido (¿archivo truncado o de otra versión?)',
      ageMin: null,
      workSetDropped: dropped,
    };
  }

  const ageMs = now - runMs;
  const ageMin = ageMinutes(now, runMs);

  if (ageMs > staleMs) {
    return {
      status: 'unhealthy',
      kind: 'stale',
      reason:
        `el barrido no completa una pasada desde hace ${ageMin} min ` +
        `(última: ${new Date(runMs).toISOString()}) — el cron diario no está corriendo`,
      ageMin,
      workSetDropped: dropped,
    };
  }

  // A recycled handle is POSITIVE evidence that an index entry now points at
  // someone else: FOMO returned a different user id for the same handle, so the
  // wallet we hold may not be that person's at all. It never self-heals (the
  // rotation policy refuses by design), so it is reported as unhealthy and the
  // operator has to decide — that is why it outranks the standing conditions.
  if (recycled > 0) {
    return {
      status: 'unhealthy',
      kind: 'recycled',
      reason:
        `${recycled} handle(s) del índice ahora pertenecen a OTRA persona ` +
        `(el userId de FOMO cambió): la wallet guardada puede no ser suya y el barrido NO la rota a propósito`,
      ageMin,
      workSetDropped: dropped,
    };
  }

  // Drift without proof of a different person: FOMO answered a different wallet
  // and the sweep refused to touch it. It may be the same person who changed
  // wallet (it will rotate once there is a userId baseline) or a name collision,
  // so it is a warning, not an outage — but it must be visible, because the
  // alternative is an index entry nobody ever revisits.
  if (drift > 0) {
    return {
      status: 'warn',
      kind: 'drift',
      reason:
        `el barrido detectó ${drift} identidad(es) donde FOMO devuelve una wallet distinta de la guardada ` +
        `y no las rotó (ver el motivo por handle en el log del job)`,
      ageMin,
      workSetDropped: dropped,
    };
  }

  // The work set being full is not an outage, but it is not healthy either: the
  // sweep keeps discovering handles it can no longer hand to the scraper, and
  // that coverage loss is silent unless someone raises the cap or prunes.
  if (dropped > 0) {
    return {
      status: 'warn',
      kind: 'cap',
      reason: `el work set del scraper está en su tope: ${dropped} handle(s) resueltos quedaron fuera en la última pasada`,
      ageMin,
      workSetDropped: dropped,
    };
  }

  const counts = [`${state.resolved ?? '?'} resueltos`, `${state.created ?? '?'} altas`];
  // Rotations are the index converging, not a fault: they show up in the health
  // line (and in every check's log) instead of triggering an alert.
  if ((state.rotated ?? 0) > 0) counts.push(`${state.rotated} rotadas`);
  return {
    status: 'healthy',
    kind: 'healthy',
    reason: `última pasada hace ${ageMin} min (${counts.join(' · ')})`,
    ageMin,
    workSetDropped: dropped,
  };
}
