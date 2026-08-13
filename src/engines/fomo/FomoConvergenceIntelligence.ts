import { ConvergenceBufferItem, BuyerInfo } from '../smartMoney/ConvergenceDetector';
import { logger } from '../../shared/logger';

export class FomoConvergenceIntelligence {
  /**
   * Calculates the overall conviction score of a FOMO Convergence.
   * Based on Wallet Quality, Buyer Strength, Temporal Intensity, and Reputation.
   *
   * @param item The convergence buffer item containing all unique buyers and timing info
   * @returns Raw Score (0-100) representing conviction
   */
  public static calculateConviction(item: ConvergenceBufferItem): number {
    const buyers = Array.from(item.uniqueBuyers.values());
    if (buyers.length === 0) return 0;

    // 1. Wallet Quality (weighted by confidence)
    let weightedQuality = 50; // Fallback if no profiled wallets exist
    
    const profiledBuyers = buyers.filter(b => b.dataQuality === 'PROFILED' && b.qualityScore !== undefined);
    
    if (profiledBuyers.length > 0) {
      let sumQualityConfidence = 0;
      let sumConfidence = 0;
      
      for (const b of profiledBuyers) {
        // If confidence is undefined or 0, we can give a tiny weight so it's not strictly 0
        const conf = b.walletConfidence && b.walletConfidence > 0 ? b.walletConfidence : 0.01;
        const qScore = b.qualityScore !== undefined ? b.qualityScore : 50;
        sumQualityConfidence += (qScore * conf);
        sumConfidence += conf;
      }
      
      if (sumConfidence > 0) {
        weightedQuality = sumQualityConfidence / sumConfidence;
      }
    }

    // 2. Buyer Strength (Saturation curve)
    // 1 buyer -> ~0.33, 2 buyers -> ~0.55, 3 buyers -> ~0.70
    const buyerStrength = 1 - Math.exp(-buyers.length / 2.5);

    // 3. Temporal Intensity (Continuous decay)
    const elapsedMs = item.lastBuyAt - item.firstBuyAt;
    const HALF_LIFE = 180000; // 3 minutes
    // Math.max(0.4, e^(-elapsed / half_life))
    const temporalIntensity = Math.max(0.4, Math.exp(-elapsedMs / HALF_LIFE));

    // 4. Reputation Modifier
    let reputationMultiplier = 1.0;
    // We can evaluate the highest reputation among buyers or the average.
    // Let's use the highest reputation to give a small boost if ELITE is present.
    const hasElite = buyers.some(b => b.smartWalletReputation === 'ELITE');
    const hasTrusted = buyers.some(b => b.smartWalletReputation === 'TRUSTED');
    
    if (hasElite) {
      reputationMultiplier = 1.10;
    } else if (hasTrusted) {
      reputationMultiplier = 1.05;
    }

    // 5. Combine into Base Score
    // Wallet quality is the dominant component (60%)
    const normalizedQuality = weightedQuality / 100;
    
    const baseScore = 
        0.60 * normalizedQuality 
      + 0.25 * buyerStrength 
      + 0.15 * temporalIntensity;

    // Apply reputation modifier and clamp to 0-100
    let rawScore = baseScore * reputationMultiplier * 100;
    
    rawScore = Math.max(0, Math.min(100, Math.round(rawScore)));

    logger.debug(`[CONVERGENCE_INTEL] ${item.tokenSymbol || item.mint} -> Score: ${rawScore} | WQ: ${weightedQuality.toFixed(1)} BS: ${buyerStrength.toFixed(2)} TI: ${temporalIntensity.toFixed(2)} RepMod: ${reputationMultiplier}`);

    return rawScore;
  }
}
