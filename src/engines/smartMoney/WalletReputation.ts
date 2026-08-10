import SmartWallet, { ISmartWallet, SmartWalletReputation, FomoClassification } from '../../models/SmartWallet';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { WalletIntelligence } from './WalletIntelligence';

export class WalletReputationEngine {
  private static readonly MIN_WIN_RATE_TRUSTED = 0.60;
  private static readonly MIN_WIN_RATE_ELITE = 0.75;
  private static readonly MIN_MEDIAN_ROI_TRUSTED = 0.50; // 50%
  private static readonly MIN_MEDIAN_ROI_ELITE = 1.00; // 100%
  
  /**
   * Recalculates and upgrades/downgrades a wallet's reputation based solely on its on-chain metrics.
   * Also updates its experimental fomoClassification based on reputation and fomoIdentity.
   */
  public static async evaluateReputation(walletAddress: string): Promise<ISmartWallet | null> {
    const wallet = await SmartWallet.findOne({ address: walletAddress });
    if (!wallet) return null;

    // 1. Calculate base on-chain metrics
    const totalTrades = wallet.wins + wallet.losses;
    wallet.tradesObserved = totalTrades;
    wallet.winRate = totalTrades > 0 ? (wallet.wins / totalTrades) : 0;

    // (Note: avgROI and medianROI should be updated by the caller Trade analyzer before calling evaluate)

    // 2. Determine On-Chain Reputation (Financial Reputation)
    const oldReputation = wallet.reputation;
    let newReputation: SmartWalletReputation = oldReputation;

    // Do not auto-upgrade blacklisted wallets
    if (oldReputation !== 'BLACKLISTED') {
      if (totalTrades < config.minTradesForWatch) {
        newReputation = 'OBSERVED';
      } else {
        if (totalTrades >= config.minTradesForElite && wallet.winRate >= this.MIN_WIN_RATE_ELITE && wallet.medianROI >= this.MIN_MEDIAN_ROI_ELITE) {
          newReputation = 'ELITE';
        } else if (totalTrades >= config.minTradesForTrusted && wallet.winRate >= this.MIN_WIN_RATE_TRUSTED && wallet.medianROI >= this.MIN_MEDIAN_ROI_TRUSTED) {
          newReputation = 'TRUSTED';
        } else if (wallet.winRate >= 0.4) {
          newReputation = 'WATCH';
        } else {
          // If performance drops below WATCH threshold, downgrade it back to OBSERVED
          newReputation = 'OBSERVED';
        }
      }
    }

    wallet.reputation = newReputation;

    if (oldReputation !== newReputation) {
      logger.info(`[REPUTATION] Wallet ${wallet.address} transitioned from ${oldReputation} -> ${newReputation} (WinRate: ${(wallet.winRate * 100).toFixed(1)}%, MedianROI: ${(wallet.medianROI * 100).toFixed(1)}%)`);
    }

    // 3. Update Smart Wallet Intelligence Scores
    if (config.smartWalletEnabled) {
      WalletIntelligence.enrichWalletProfile(wallet);
    }

    // 3. Determine FOMO Experimental Classification (Contextual)
    // Rule: Elite/Trusted = "Smart Money"
    const isOnChainSmart = newReputation === 'ELITE' || newReputation === 'TRUSTED';
    const hasFomoIdentity = !!wallet.fomoHandle;
    const hasHighFollowers = (wallet.fomoFollowers || 0) > 1000;

    if (isOnChainSmart && hasFomoIdentity) {
      wallet.fomoClassification = 'FOMO_SMART_MONEY';
    } else if (isOnChainSmart && !hasFomoIdentity) {
      wallet.fomoClassification = 'HIDDEN_SMART_MONEY';
    } else if (!isOnChainSmart && hasFomoIdentity && hasHighFollowers) {
      wallet.fomoClassification = 'FOMO_POPULAR';
    } else {
      wallet.fomoClassification = 'UNKNOWN';
    }

    await wallet.save();
    return wallet;
  }
}
