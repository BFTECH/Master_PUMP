/**
 * ExitRule — the explicit, versioned exit definition used to measure REAL
 * per-class performance.
 * =============================================================================
 * WHY THIS EXISTS
 * The class reports used to call a signal a "win" whenever its PEAK ROI rose
 * above 0%. That is not a trade anyone can take: nobody exits at the peak, and a
 * token that spikes +3% and bleeds to -90% counted as a win. It also inflated the
 * numbers badly — the old report showed a 74.5% global win rate, and once the
 * report stopped measuring only the feed that figure collapsed to 31.9% on the
 * same "peak > 0" definition.
 *
 * THE RULE (v1, see DEFAULT_EXIT_RULE)
 *   - Take profit at +50%  → exit
 *   - Stop loss at -30%    → exit
 *   - Time stop at 60 min  → exit at the last observed ROI
 * FIRST TOUCH wins: whichever level the price reaches first, in time order.
 *
 * GRANULARITY LIMIT (stated on purpose, not papered over)
 * FomoRoiTrackerCron samples every 15 minutes (and its per-cycle cap can space
 * samples further apart), so a level crossed BETWEEN two samples is invisible.
 * The scoring therefore uses ONLY the sampled path: if no sample reaches a
 * level inside the horizon, the trade is scored as a time exit, never promoted
 * to a TP on the strength of `maxRoi`.
 *
 * WHY NOT USE maxRoi: maxRoi is the peak over the token's WHOLE tracked life,
 * not over the horizon. Feeding it in promoted a +50% print that happened after
 * the hour into a "TP hit inside the hour" — a test caught exactly that. The
 * bias here is deliberately conservative: a real TP missed between samples is
 * scored as a time exit, so the measured win rate can understate, never
 * overstate.
 */

export const EXIT_RULE_VERSION = 'v1';

export interface ExitRule {
  version: string;
  takeProfitPct: number;
  stopLossPct: number;
  horizonMs: number;
}

export const DEFAULT_EXIT_RULE: ExitRule = {
  version: EXIT_RULE_VERSION,
  takeProfitPct: 50,
  stopLossPct: -30,
  horizonMs: 60 * 60 * 1000,
};

export type ExitOutcome = 'TP' | 'SL' | 'TIME_WIN' | 'TIME_LOSS' | 'NO_DATA';

export interface RoiSample {
  /** Observation time, epoch ms. */
  t: number;
  /** ROI (%) versus the market cap captured at signal time. */
  roi: number;
}

export interface ExitResult {
  outcome: ExitOutcome;
  /** Realised ROI (%) under the rule: the TP/SL level, or the last ROI at the horizon. */
  roi: number;
  /** Time held, ms from the signal (undefined when there is no data). */
  heldMs?: number;
  /** Samples that fell inside the horizon (the window the decision came from). */
  samples: number;
  version: string;
}

/**
 * Evaluates one token's sampled ROI path against the rule.
 *
 * @param samples   ROI observations, any order (sorted internally).
 * @param rule      The rule to apply.
 * @param signalAtMs Signal time (epoch ms). Defaults to the first sample.
 * @param nowMs     Evaluation time (epoch ms). Defaults to now; injected so the
 *                  "still open" rule below stays deterministic in tests.
 */
export function evaluateExitRule(
  samples: RoiSample[] | undefined,
  rule: ExitRule = DEFAULT_EXIT_RULE,
  signalAtMs?: number,
  nowMs: number = Date.now()
): ExitResult {
  const noData: ExitResult = {
    outcome: 'NO_DATA',
    roi: 0,
    samples: 0,
    version: rule.version,
  };

  if (!Array.isArray(samples) || samples.length === 0) return noData;

  const clean = samples
    .filter((s) => s && Number.isFinite(s.t) && Number.isFinite(s.roi))
    .sort((a, b) => a.t - b.t);
  if (clean.length === 0) return noData;

  const start = Number.isFinite(signalAtMs) ? (signalAtMs as number) : clean[0].t;
  const deadline = start + rule.horizonMs;
  const window = clean.filter((s) => s.t >= start && s.t <= deadline);

  // No observation inside the horizon: the path is unknowable, so we refuse to
  // score it rather than guess from an out-of-window sample.
  if (window.length === 0) return noData;

  // FIRST TOUCH, in time order.
  for (const s of window) {
    if (s.roi >= rule.takeProfitPct) {
      return {
        outcome: 'TP',
        roi: rule.takeProfitPct,
        heldMs: s.t - start,
        samples: window.length,
        version: rule.version,
      };
    }
    if (s.roi <= rule.stopLossPct) {
      return {
        outcome: 'SL',
        roi: rule.stopLossPct,
        heldMs: s.t - start,
        samples: window.length,
        version: rule.version,
      };
    }
  }

  // No level was touched. If the horizon has NOT yet elapsed the trade is still
  // OPEN, which is not the same as a loss: the seed sample sits at exactly 0% and
  // `0 > 0` is false, so without this guard every freshly-signalled token was
  // scored as a time loss and the rule's win rate started at zero. A TP/SL above
  // still resolves immediately — only an unresolved position has to wait.
  if (nowMs < start + rule.horizonMs) return noData;

  // Time stop: exit at the last observation inside the horizon. A level crossed
  // between samples is NOT assumed (see the header on why maxRoi is unusable).
  const last = window[window.length - 1];
  const win = last.roi > 0;
  return {
    outcome: win ? 'TIME_WIN' : 'TIME_LOSS',
    roi: last.roi,
    heldMs: last.t - start,
    samples: window.length,
    version: rule.version,
  };
}

export interface ExitRuleSummary {
  /** Tokens with a decidable outcome under the rule. */
  n: number;
  wins: number;
  losses: number;
  /** Win rate (%) over the decidable sample, or null when there is none yet. */
  wr: number | null;
}

/** A win is a TP hit or a positive time exit; everything else is a loss. */
export function summarizeExitRule(tokens: Array<{ exit?: ExitResult }>): ExitRuleSummary {
  const evaluated = tokens.filter(
    (t) => t.exit && t.exit.outcome !== 'NO_DATA'
  ) as Array<{ exit: ExitResult }>;
  const wins = evaluated.filter(
    (t) => t.exit.outcome === 'TP' || t.exit.outcome === 'TIME_WIN'
  ).length;
  return {
    n: evaluated.length,
    wins,
    losses: evaluated.length - wins,
    wr: evaluated.length > 0 ? (wins / evaluated.length) * 100 : null,
  };
}

export function formatExitRuleSummary(
  s: ExitRuleSummary,
  rule: ExitRule = DEFAULT_EXIT_RULE
): string {
  const label = `rule ${rule.version} (TP +${rule.takeProfitPct}% / SL ${rule.stopLossPct}% / ${Math.round(rule.horizonMs / 60000)}m)`;
  if (s.n === 0) return `<i>${label}: no samples yet</i>`;
  return `${label}: <b>${s.wr!.toFixed(1)}%</b> (${s.wins}W/${s.losses}L)`;
}
