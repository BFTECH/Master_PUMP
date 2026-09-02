/**
 * liveReputation.ts — SINGLE SOURCE OF TRUTH for the honest (live) metric.
 * =============================================================================
 * Every place that tiers or ranks wallets by performance MUST use the helpers
 * here so all lists are coherent: reputation engine (WalletReputation),
 * hourly top-20 auto-calibration, daily #1 top-trader recommendation, etc.
 *
 * LIVE metric = judged by CURRENT token ROI (latestRoi, refreshed every 15 min
 * by FomoRoiTrackerCron) instead of historical peaks. A token that spiked
 * +300% and is now -90% counts as a LOSS here.
 *
 * Data-quality guard: live numbers are only trusted when the evaluated sample
 * is large enough AND representative of the wallet's real volume. Without it a
 * wallet like @jebbas (273 buys, only 4 trackable = 1.5%) would be tiered or
 * ranked on a meaningless sliver. Below the guard the wallet is FROZEN /
 * excluded — no data ≠ bad performance.
 */
import SmartWallet from '../../models/SmartWallet';
import { config } from '../../shared/config';

/** Min fraction of a wallet's window buys that must have a tracked ROI outcome. */
export const MIN_LIVE_COVERAGE = 0.30;

/** Top lists (top 20 / #1) require ≈100% LIVE win rate. */
export const MIN_LIVE_WIN_RATE_TOP = 0.999;

/** Top lists require at least this many LIVE wins. */
export const MIN_LIVE_WINS_TOP = 4;

export interface LiveMetrics {
  liveWins: number;
  liveLosses: number;
  evaluated: number;    // buys with a resolved live outcome (wins + losses)
  unresolved: number;   // buys without an ROI outcome in the window
  coverage: number;     // evaluated / (evaluated + unresolved)
  liveTrades: number;   // wins + losses (== evaluated when data is consistent)
  winRateLive: number;  // liveWins / liveTrades (0 when no data)
}

export function getLiveMetrics(wallet: any): LiveMetrics {
  const liveWins = Number(wallet.winsLive) || 0;
  const liveLosses = Number(wallet.lossesLive) || 0;
  const liveTrades = liveWins + liveLosses;
  const evaluatedRaw = wallet.evaluatedBuys;
  const evaluated = (typeof evaluatedRaw === 'number' && Number.isFinite(evaluatedRaw))
    ? evaluatedRaw
    : liveTrades;
  const unresolved = Number(wallet.unresolvedBuys) || 0;
  const total = evaluated + unresolved;
  const coverage = total > 0 ? evaluated / total : 0;
  const winRateLive = liveTrades > 0 ? liveWins / liveTrades : 0;
  return { liveWins, liveLosses, evaluated, unresolved, coverage, liveTrades, winRateLive };
}

/**
 * Data-quality guard shared by reputation tiers AND top lists: minimum
 * evaluated sample + minimum coverage + internal consistency.
 */
export function hasEnoughLiveData(wallet: any): boolean {
  const m = getLiveMetrics(wallet);
  return (
    m.evaluated >= config.minTradesForTrusted &&
    m.coverage >= MIN_LIVE_COVERAGE &&
    m.liveTrades === m.evaluated // integrity: evaluatedBuys must equal wins+losses
  );
}

export interface QualifiedTopTrader {
  handle: string;
  walletAddress?: string;
  wins: number;      // LIVE wins
  losses: number;    // LIVE losses
  evaluated: number;
  coverage: number;
  winRate: number;   // LIVE win rate
  avgRoi: number;    // LIVE avg ROI (%)
  reputation?: string;
}

/**
 * Selects the qualified top traders using the SAME honest criterion everywhere:
 * active identity + >= MIN_LIVE_WINS_TOP live wins + 0 live losses +
 * ~100% live WR + data-quality guard. Ranked by live wins desc, live avg ROI
 * desc. Returns fewer than `limit` when few qualify (never pads with unproven
 * wallets).
 */
export async function selectQualifiedTopTraders(
  identityHandles: Set<string>,
  limit = 20
): Promise<QualifiedTopTrader[]> {
  const candidates = await SmartWallet.find({
    fomoHandle: { $exists: true, $ne: '' },
    winsLive: { $gte: MIN_LIVE_WINS_TOP },
    lossesLive: 0,
  })
    .sort({ winsLive: -1, avgRoiLive: -1 })
    .lean();

  const selected: QualifiedTopTrader[] = [];
  for (const sw of candidates as any[]) {
    if (selected.length >= limit) break;
    const handle = String(sw.fomoHandle || '').toLowerCase().replace(/^@+/, '').trim();
    if (!handle || !identityHandles.has(handle)) continue;   // only active identities
    if (!hasEnoughLiveData(sw)) continue;                    // data-quality guard
    const m = getLiveMetrics(sw);
    if (m.winRateLive < MIN_LIVE_WIN_RATE_TOP) continue;     // ~100% live WR
    selected.push({
      handle,
      walletAddress: sw.address,
      wins: m.liveWins,
      losses: m.liveLosses,
      evaluated: m.evaluated,
      coverage: m.coverage,
      winRate: m.winRateLive,
      avgRoi: Number(sw.avgRoiLive) || 0,
      reputation: sw.reputation,
    });
  }
  return selected;
}