import { ISmartWallet } from '../../models/SmartWallet';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';

export class WalletIntelligence {
  
  /**
   * Calculate confidence based on sample size (resolved trades).
   * Uses an asymptotic curve where more trades = higher confidence, approaching 1.0.
   */
  public static calculateConfidence(sampleSize: number): number {
    if (sampleSize <= 0) return 0;
    // k = 0.2 means at 3 trades, conf ~ 0.45; at 10 trades, conf ~ 0.86; at 20 trades, conf ~ 0.98
    const k = 0.2;
    const rawConfidence = 1 - Math.exp(-k * sampleSize);
    return Math.max(0, Math.min(1.0, rawConfidence));
  }

  /**
   * Calculate recency weight based on the last trade date.
   * Decays from 1.0 down to ~0.1 based on SMART_WALLET_DECAY_DAYS half-life.
   */
  public static calculateRecencyWeight(lastTradeAt: Date | undefined): number {
    if (!lastTradeAt) return 0;
    
    const now = Date.now();
    const tradeMs = lastTradeAt.getTime();
    if (tradeMs > now) return 1.0; // Guard against future dates
    
    const daysSinceLastTrade = (now - tradeMs) / (1000 * 60 * 60 * 24);
    
    // Half-life decay: Weight = 0.5 ^ (days / decayDays)
    const decayDays = config.smartWalletDecayDays || 30;
    const weight = Math.pow(0.5, daysSinceLastTrade / decayDays);
    
    // Minimum floor to avoid zeroing out completely unless it's been years
    return Math.max(0.05, Math.min(1.0, weight));
  }

  /**
   * Calculate the historical Quality Score of the wallet (0 to 100).
   * Purely evaluates how "good" the trader is based on their stats, agnostic of confidence.
   */
  public static calculateQualityScore(wallet: Partial<ISmartWallet>): number {
    const winRate = wallet.winRate || 0;
    const avgROI = wallet.avgROI || 0;
    const rugExposure = wallet.rugExposure || 0;
    const realizedPnL = wallet.realizedPnL || 0;
    
    // Base 1: Win Rate contribution (0-50 points)
    // 60% win rate = 30 points. 100% = 50 points.
    let score = winRate * 50;

    // Base 2: ROI contribution (0-50 points)
    // 0% ROI = 0. 50% ROI = 25. 100%+ ROI = 50.
    // If negative ROI, penalize.
    let roiScore = 0;
    if (avgROI > 0) {
      roiScore = Math.min(avgROI * 50, 50); // Assumes avgROI is represented as decimal, e.g., 1.5 = 150%
    } else {
      roiScore = Math.max(avgROI * 50, -50); // Negative penalty
    }
    score += roiScore;

    // Adjustment 1: Rug Exposure penalty (subtract up to 30 points)
    // If 100% of trades hit a rug, subtract 30.
    const rugPenalty = rugExposure * 30;
    score -= rugPenalty;

    // Adjustment 2: Profitability boost
    // If realized PnL is significantly positive, give a small flat boost
    if (realizedPnL > 5) score += 5; // > 5 SOL profit
    if (realizedPnL > 25) score += 10; // > 25 SOL profit
    
    // Negative PnL penalty
    if (realizedPnL < 0) score -= 10;

    return Math.max(0, Math.min(100, score));
  }

  /**
   * Re-evaluates a wallet, updates its intelligence metrics, and returns the updated wallet.
   * Note: This does not call save() on Mongoose. The caller must save.
   */
  public static enrichWalletProfile(wallet: ISmartWallet): ISmartWallet {
    try {
      // Use resolvedTrades if available, otherwise fallback to tradesObserved
      const sampleSize = wallet.resolvedTrades > 0 ? wallet.resolvedTrades : wallet.tradesObserved;
      
      wallet.qualityScore = this.calculateQualityScore(wallet);
      wallet.confidence = this.calculateConfidence(sampleSize);
      // We don't save recency statically in the DB because it changes every minute.
      // Recency is computed dynamically during convergence.
      
      wallet.lastEvaluatedAt = new Date();
    } catch (error) {
      logger.error(`[WalletIntelligence] Failed to enrich wallet ${wallet.address}`, { error });
    }
    return wallet;
  }
}
