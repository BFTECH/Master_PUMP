import { logger } from '../../shared/logger';
import { signalSourceModeService } from './SignalSourceModeService';
import { fomoWatchlistService, WatchedInfo } from './FomoWatchlistService';

export interface GateResult {
  allowed: boolean;
  reason: string;
  mode: string;
  fomoWatched?: WatchedInfo | null;
}

class SignalSourceGate {

  /**
   * Evaluate whether a signal should pass through to Telegram.
   * This is the SINGLE point of decision for all signal paths.
   *
   * @param wallet - The Solana wallet that generated the signal
   * @param signalType - For logging: 'smart_money_entry' | 'fomo_buy' | 'other'
   * @returns GateResult indicating whether to allow or block
   */
  async evaluate(wallet: string, signalType: string = 'unknown'): Promise<GateResult> {
    const mode = await signalSourceModeService.getMode();

    // ── ALL SOURCES: everything passes ──────────────────────────────────
    if (mode === 'all_sources') {
      return {
        allowed: true,
        reason: 'ALL_SOURCES_MODE',
        mode: 'all_sources',
      };
    }

    // ── FOMO ONLY: must be in watchlist ─────────────────────────────────
    if (mode === 'fomo_only') {
      // Try to look up FOMO watchlist — failsafe: if lookup fails, BLOCK
      let fomo: WatchedInfo | null = null;
      try {
        fomo = await fomoWatchlistService.isWatched(wallet);
      } catch (err: any) {
        logger.error(`[FOMO_GATE] Watchlist lookup failed for ${wallet.substring(0, 12)}...: ${err.message}`);
        return {
          allowed: false,
          reason: 'WATCHLIST_LOOKUP_FAILED',
          mode: 'fomo_only',
          fomoWatched: null,
        };
      }

      if (!fomo || !fomo.watched) {
        logger.info(
          `[FOMO_GATE] BLOCK — mode=fomo_only wallet=${wallet.substring(0, 12)}... ` +
          `signal=${signalType} reason=NOT_IN_FOMO_WATCHLIST`
        );
        return {
          allowed: false,
          reason: 'NOT_IN_FOMO_WATCHLIST',
          mode: 'fomo_only',
          fomoWatched: fomo,
        };
      }

      if (!fomo.enabled) {
        logger.info(
          `[FOMO_GATE] BLOCK — mode=fomo_only wallet=${wallet.substring(0, 12)}... ` +
          `signal=${signalType} reason=FOMO_DISABLED`
        );
        return {
          allowed: false,
          reason: 'FOMO_DISABLED',
          mode: 'fomo_only',
          fomoWatched: fomo,
        };
      }

      // Wallet is in FOMO watchlist, enabled — ALLOW
      logger.info(
        `[FOMO_GATE] ALLOW — mode=fomo_only wallet=${wallet.substring(0, 12)}... ` +
        `signal=${signalType} handle=@${fomo.handle || 'N/A'}`
      );
      return {
        allowed: true,
        reason: 'FOMO_VERIFIED',
        mode: 'fomo_only',
        fomoWatched: fomo,
      };
    }

    // Should never reach here
    return {
      allowed: false,
      reason: 'UNKNOWN_MODE',
      mode,
    };
  }
}

export const signalSourceGate = new SignalSourceGate();
export default signalSourceGate;
