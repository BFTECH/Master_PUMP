import { ConvergenceBufferItem, BuyerInfo } from '../smartMoney/ConvergenceDetector';
import { logger } from '../../shared/logger';

export class FomoConvergenceIntelligence {
  /**
   * Calculates the overall conviction score of a FOMO Convergence.
   * Based on Wallet Quality, Buyer Strength, Temporal Intensity, and Reputation.
   *
   * Two quality paths:
   *   - PROFILED (on-chain monitor): weighted by wallet confidence, as before.
   *   - UNPROFILED (feed signals): derived from the strongest buyer's capital
   *     (quote spent) and influence (followers), so the score is not a constant.
   *
   * @returns Raw Score (0-100) representing conviction
   */
  public static calculateConviction(item: ConvergenceBufferItem): number {
    const buyers = Array.from(item.uniqueBuyers.values());
    if (buyers.length === 0) return 0;

    // 1. Wallet Quality (weighted by confidence when profiled, else feed-based)
    let weightedQuality = 50; // fallback

    const profiledBuyers = buyers.filter((b) => b.dataQuality === 'PROFILED' && b.qualityScore !== undefined);

    if (profiledBuyers.length > 0) {
      let sumQualityConfidence = 0;
      let sumConfidence = 0;

      for (const b of profiledBuyers) {
        // If confidence is undefined or 0, give a tiny weight so it's not strictly 0
        const conf = b.walletConfidence && b.walletConfidence > 0 ? b.walletConfidence : 0.01;
        const qScore = b.qualityScore !== undefined ? b.qualityScore : 50;
        sumQualityConfidence += qScore * conf;
        sumConfidence += conf;
      }

      if (sumConfidence > 0) {
        weightedQuality = sumQualityConfidence / sumConfidence;
      }
    } else {
      // Feed path: no on-chain profile data, so derive quality from the
      // strongest buyer's capital + influence (see feedQuality).
      weightedQuality = FomoConvergenceIntelligence.feedQuality(buyers);
    }

    // 2. Buyer Strength (Saturation curve)
    // 1 buyer -> ~0.33, 2 buyers -> ~0.55, 3 buyers -> ~0.70
    const buyerStrength = 1 - Math.exp(-buyers.length / 2.5);

    // 3. Temporal Intensity (Continuous decay)
    const elapsedMs = item.lastBuyAt - item.firstBuyAt;
    const HALF_LIFE = 180000; // 3 minutes
    const temporalIntensity = Math.max(0.4, Math.exp(-elapsedMs / HALF_LIFE));

    // 4. Reputation Modifier (on-chain profiler only — feed signals carry no
    //    smartWalletReputation, so this stays 1.0 for the feed path).
    let reputationMultiplier = 1.0;
    const hasElite = buyers.some((b) => b.smartWalletReputation === 'ELITE');
    const hasTrusted = buyers.some((b) => b.smartWalletReputation === 'TRUSTED');

    if (hasElite) {
      reputationMultiplier = 1.1;
    } else if (hasTrusted) {
      reputationMultiplier = 1.05;
    }

    // 5. Combine into Base Score (wallet quality dominates at 60%)
    const normalizedQuality = weightedQuality / 100;

    const baseScore =
      0.6 * normalizedQuality +
      0.25 * buyerStrength +
      0.15 * temporalIntensity;

    // Apply reputation modifier and clamp to 0-100
    let rawScore = baseScore * reputationMultiplier * 100;
    rawScore = Math.max(0, Math.min(100, Math.round(rawScore)));

    logger.debug(
      `[CONVERGENCE_INTEL] ${item.tokenSymbol || item.mint} -> Score: ${rawScore} | WQ: ${weightedQuality.toFixed(1)} BS: ${buyerStrength.toFixed(2)} TI: ${temporalIntensity.toFixed(2)} RepMod: ${reputationMultiplier}`
    );

    return rawScore;
  }

  /**
   * Feed-path wallet quality, mapped to the same 50..100 band as the profiled
   * fallback (50 = neutral when no data exists). Derived from the strongest
   * buyer's:
   *   - capital:   quote spent (SOL/USDC), log-scaled — 50 → full
   *   - influence: fomo.family followers, log-scaled — 100k → full
   *
   * Weights (0.6 capital / 0.4 influence) are tunable. FOMO tiers are currently
   * all `VERIFIED` (undifferentiated), so they add no signal today; re-add a
   * tier term once FomoTraderRanking sync populates TOP_10/TOP_50/SMART_MONEY.
   */
  private static feedQuality(buyers: BuyerInfo[]): number {
    let maxSol = 0;
    let maxFollowers = 0;
    for (const b of buyers) {
      if ((b.solSpent || 0) > maxSol) maxSol = b.solSpent || 0;
      if ((b.followers || 0) > maxFollowers) maxFollowers = b.followers || 0;
    }

    const capital = maxSol > 0 ? Math.min(1, Math.log10(1 + maxSol) / Math.log10(1 + 50)) : 0;
    const influence = maxFollowers > 0 ? Math.min(1, Math.log10(1 + maxFollowers) / Math.log10(1 + 100000)) : 0;

    const normalized = 0.6 * capital + 0.4 * influence;
    return 50 + 50 * normalized;
  }
}
