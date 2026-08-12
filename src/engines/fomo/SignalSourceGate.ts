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

    // ── SINGLE HANDLE: only the selected handle's wallet passes ────────
    if (mode === 'single_handle') {
      const selectedHandle = await signalSourceModeService.getHandle();
      if (!selectedHandle) {
        logger.info('[FOMO_GATE] BLOCK — mode=single_handle reason=NO_HANDLE_SELECTED');
        return { allowed: false, reason: 'NO_HANDLE_SELECTED', mode };
      }

      let entry: any = null;
      try {
        entry = await fomoWatchlistService.findByHandle(selectedHandle);
      } catch (err: any) {
        logger.error(`[FOMO_GATE] Handle lookup failed for @${selectedHandle}: ${err.message}`);
        return { allowed: false, reason: 'WATCHLIST_LOOKUP_FAILED', mode, fomoWatched: null };
      }

      if (!entry || !entry.enabled || !entry.wallet) {
        logger.info(`[FOMO_GATE] BLOCK — mode=single_handle handle=@${selectedHandle} reason=SELECTED_HANDLE_NOT_READY`);
        return { allowed: false, reason: 'SELECTED_HANDLE_NOT_READY', mode, fomoWatched: null };
      }

      if (wallet !== entry.wallet) {
        logger.info(
          `[FOMO_GATE] BLOCK — mode=single_handle wallet=${wallet.substring(0, 12)}... ` +
          `signal=${signalType} reason=NOT_SELECTED_HANDLE (@${selectedHandle})`
        );
        return { allowed: false, reason: 'NOT_SELECTED_HANDLE', mode, fomoWatched: null };
      }

      const fomo: WatchedInfo = { watched: true, source: 'fomo', handle: entry.handle, wallet: entry.wallet, enabled: true };
      logger.info(`[FOMO_GATE] ALLOW — mode=single_handle wallet=${wallet.substring(0, 12)}... signal=${signalType} handle=@${selectedHandle}`);
      return { allowed: true, reason: 'SINGLE_HANDLE_ALLOWED', mode, fomoWatched: fomo };
    }

    // ── FOMO ONLY / SINGLE ELITE: must be in watchlist ─────────────────
    if (mode === 'fomo_only' || mode === 'single_elite') {
      // Try to look up FOMO watchlist — failsafe: if lookup fails, BLOCK
      let fomo: WatchedInfo | null = null;
      try {
        fomo = await fomoWatchlistService.isWatched(wallet);
      } catch (err: any) {
        logger.error(`[FOMO_GATE] Watchlist lookup failed for ${wallet.substring(0, 12)}...: ${err.message}`);
        return {
          allowed: false,
          reason: 'WATCHLIST_LOOKUP_FAILED',
          mode,
          fomoWatched: null,
        };
      }

      if (!fomo || !fomo.watched) {
        logger.info(
          `[FOMO_GATE] BLOCK — mode=${mode} wallet=${wallet.substring(0, 12)}... ` +
          `signal=${signalType} reason=NOT_IN_FOMO_WATCHLIST`
        );
        return {
          allowed: false,
          reason: 'NOT_IN_FOMO_WATCHLIST',
          mode,
          fomoWatched: fomo,
        };
      }

      if (!fomo.enabled) {
        logger.info(
          `[FOMO_GATE] BLOCK — mode=${mode} wallet=${wallet.substring(0, 12)}... ` +
          `signal=${signalType} reason=FOMO_DISABLED`
        );
        return {
          allowed: false,
          reason: 'FOMO_DISABLED',
          mode,
          fomoWatched: fomo,
        };
      }

      // Wallet is in FOMO watchlist, enabled — ALLOW
      logger.info(
        `[FOMO_GATE] ALLOW — mode=${mode} wallet=${wallet.substring(0, 12)}... ` +
        `signal=${signalType} handle=@${fomo.handle || 'N/A'}`
      );
      return {
        allowed: true,
        reason: mode === 'single_elite' ? 'SINGLE_ELITE_ALLOWED' : 'FOMO_VERIFIED',
        mode,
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
