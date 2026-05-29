import Token from '../../models/Token';
import { logger } from '../../shared/logger';
import { RugDetectors } from './RugDetectors';
import { RiskAnalysisResult } from './types';
import { alphaScoringQueue } from '../../queue/queues';
import { TradeReconstructionEngine } from '../tradeReconstruction/TradeReconstructionEngine';

export class RiskEngine {
  /**
   * Run all risk detectors and compute a final Rug Probability Score (0-100).
   */
  public async analyzeToken(mint: string): Promise<RiskAnalysisResult | null> {
    try {
      const token = await Token.findOne({ mint });
      if (!token) {
        logger.warn(`[RISK_ENGINE] Token not found for risk analysis: ${mint}`);
        return null;
      }

      // Reconstruct trades to ensure fresh data in MongoDB for detectors
      await TradeReconstructionEngine.reconstructTrades(mint);

      // Run detectors in parallel
      const [
        bundledSupply,
        fakeLiquidity,
        creatorConcentration,
        recycledDeployer,
        washTrading,
        sniperOnlyActivity,
        fakeMomentum,
        instantDumps,
        suspiciousHolderDist,
        sameFundingWallets,
      ] = await Promise.all([
        RugDetectors.bundledSupply(mint),
        RugDetectors.fakeLiquidity(mint),
        RugDetectors.creatorConcentration(mint, token.creator),
        RugDetectors.recycledDeployer(token.creator),
        RugDetectors.washTrading(mint),
        RugDetectors.sniperOnlyActivity(mint),
        RugDetectors.fakeMomentum(mint),
        RugDetectors.instantDumps(mint),
        RugDetectors.suspiciousHolderDist(mint),
        RugDetectors.sameFundingWallets(mint),
      ]);

      // Calculate weighted score
      const weightedScore = 
        (bundledSupply * 0.20) +
        (fakeLiquidity * 0.15) +
        (creatorConcentration * 0.15) +
        (recycledDeployer * 0.15) +
        (washTrading * 0.10) +
        (sniperOnlyActivity * 0.08) +
        (fakeMomentum * 0.07) +
        (instantDumps * 0.05) +
        (suspiciousHolderDist * 0.03) +
        (sameFundingWallets * 0.02);

      const rugProbability = Math.round(weightedScore * 100);

      // Save to MongoDB
      token.riskScore = rugProbability;
      
      // If rug probability is extremely high, mark token status accordingly
      if (rugProbability > 85) {
        token.status = 'rugged';
      }
      
      await token.save();

      logger.info(`[RISK_ENGINE] Token ${token.symbol} (${mint}) analyzed. Rug Probability: ${rugProbability}%`);

      // Enqueue to Alpha scoring
      await alphaScoringQueue.add('alpha-scoring', { mint });

      return {
        mint,
        rugProbability,
        breakdown: {
          bundledSupply,
          fakeLiquidity,
          creatorConcentration,
          recycledDeployer,
          washTrading,
          sniperOnlyActivity,
          fakeMomentum,
          instantDumps,
          suspiciousHolderDist,
          sameFundingWallets,
        }
      };
    } catch (error: any) {
      logger.error(`[RISK_ENGINE] Error analyzing risk for ${mint}:`, error.message);
      return null;
    }
  }
}
