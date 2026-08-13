import { logger } from '../../shared/logger';
import { FomoWalletIndex } from './FomoWalletIndex';

export interface GateResult {
  accepted: boolean;
  source?: string;
  wallet?: string;
  handle?: string;
  reason?: string;
}

class SignalSourceGate {
  /**
   * Evaluate whether a signal should pass through to Telegram.
   * This is the SINGLE point of decision for all signal paths.
   *
   * @param wallet - The Solana wallet that generated the signal
   * @returns GateResult indicating whether to allow or block
   */
  async evaluate(wallet: string): Promise<GateResult> {
    // 1. Check if it exists in FomoWalletIndex
    if (!(await FomoWalletIndex.isFomoWallet(wallet))) {
      logger.info(`[FOMO_GATE] BLOCK — wallet=${wallet.substring(0, 12)}... reason=NOT_IN_FOMO_INDEX`);
      return { accepted: false, reason: 'NOT_IN_FOMO_INDEX' };
    }

    // 2. Must have a valid canonical handle
    const handle = await FomoWalletIndex.getCanonicalHandle(wallet);
    if (!handle) {
      logger.info(`[FOMO_GATE] BLOCK — wallet=${wallet.substring(0, 12)}... reason=NO_CANONICAL_HANDLE`);
      return { accepted: false, reason: 'NO_CANONICAL_HANDLE' };
    }

    // Since it's in the index, we assume it's an active FOMO wallet for now.
    // (If you have an "isActive" check in FomoWalletIndex, add it here).

    logger.info(`[FOMO_GATE] ALLOW — wallet=${wallet.substring(0, 12)}... handle=@${handle}`);
    
    return {
      accepted: true,
      source: 'FOMO',
      wallet,
      handle
    };
  }
}

export const signalSourceGate = new SignalSourceGate();
export default signalSourceGate;
