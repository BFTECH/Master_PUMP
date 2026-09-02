import SmartWallet, { ISmartWallet, SmartWalletReputation, FomoClassification } from '../../models/SmartWallet';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { WalletIntelligence } from './WalletIntelligence';

export class WalletReputationEngine {
  private static readonly MIN_WIN_RATE_TRUSTED = 0.60;
  private static readonly MIN_WIN_RATE_ELITE = 0.75;

  // Honest live-metric data guard: LIVE win rate only drives tiers when the
  // evaluated sample is large enough AND representative of the wallet's real
  // volume. Without it a wallet like @jebbas (273 buys, only 4 trackable = 1.5%)
  // would be tiered on a meaningless 4-trade sample. Below the guard the tier
  // is FROZEN (no data ≠ bad performance) to avoid unfair data-driven demotions.
  private static readonly MIN_LIVE_COVERAGE = 0.30; // evaluated/(evaluated+unresolved)

  /**
   * Recalculates and upgrades/downgrades a wallet's reputation based solely on its metrics.
   * Also updates its experimental fomoClassification based on reputation and fomoIdentity.
   *
   * TIER SOURCE: the LIVE (honest) family — winRateLive/winsLive/lossesLive/
   * evaluatedBuys/unresolvedBuys computed by SmartWalletPerformanceTracker from
   * CURRENT token ROI (latestRoi), not historical peaks. Legacy wins/winRate
   * (peak-based) are kept for display/backward-compat only.
   */
  public static async evaluateReputation(walletAddress: string): Promise<ISmartWallet | null> {
    const wallet = await SmartWallet.findOne({ address: walletAddress });
    if (!wallet) return null;

    // 1. Legacy display metrics (peak-based, backward compatible — NOT used for tiers).
    const totalTrades = wallet.wins + wallet.losses;
    wallet.tradesObserved = totalTrades;
    wallet.winRate = totalTrades > 0 ? (wallet.wins / totalTrades) : 0;

    // 2. Determine On-Chain Reputation (Financial Reputation) — HONEST live path.
    const oldReputation = wallet.reputation;
    let newReputation: SmartWalletReputation = oldReputation;

    if (oldReputation === 'BLACKLISTED') {
      // Never auto-change blacklisted wallets.
      wallet.reputation = newReputation;
    } else {
      const liveWins = Number(wallet.winsLive) || 0;
      const liveLosses = Number(wallet.lossesLive) || 0;
      const evaluatedRaw = wallet.evaluatedBuys;
      const evaluated = (typeof evaluatedRaw === 'number' && Number.isFinite(evaluatedRaw))
        ? evaluatedRaw
        : liveWins + liveLosses;
      const unresolved = Number(wallet.unresolvedBuys) || 0;
      const totalBuys = evaluated + unresolved;
      const coverage = totalBuys > 0 ? evaluated / totalBuys : 0;
      const liveTrades = liveWins + liveLosses;
      const winRateLive = liveTrades > 0 ? liveWins / liveTrades : 0;
      wallet.winRateLive = winRateLive; // keep in sync with stored value

      const hasEnoughLiveData =
        evaluated >= config.minTradesForTrusted &&
        coverage >= this.MIN_LIVE_COVERAGE &&
        liveTrades === evaluated; // evaluatedBuys must equal wins+losses (integrity)

      if (!hasEnoughLiveData) {
        // Data-quality guard: freeze tiers that need more (or more
        // representative) live evidence; untiered wallets stay OBSERVED.
        if (oldReputation === 'ELITE' || oldReputation === 'TRUSTED' || oldReputation === 'WATCH') {
          newReputation = oldReputation; // FROZEN — insufficient live data
        } else {
          newReputation = 'OBSERVED';
        }
      } else if (liveTrades < config.minTradesForWatch) {
        newReputation = 'OBSERVED';
      } else if (liveTrades >= config.minTradesForElite && winRateLive >= this.MIN_WIN_RATE_ELITE) {
        newReputation = 'ELITE';
      } else if (liveTrades >= config.minTradesForTrusted && winRateLive >= this.MIN_WIN_RATE_TRUSTED) {
        newReputation = 'TRUSTED';
      } else if (winRateLive >= 0.4) {
        newReputation = 'WATCH';
      } else {
        // Performance dropped below WATCH → downgrade to OBSERVED.
        newReputation = 'OBSERVED';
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
