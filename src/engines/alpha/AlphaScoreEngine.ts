import Token from '../../models/Token';
import Trade from '../../models/Trade';
import SmartWallet from '../../models/SmartWallet';
import Alert from '../../models/Alert';
import { logger } from '../../shared/logger';
import { ScoreWeightsManager } from './ScoreWeights';
import { getSystemConfig } from '../../models/SystemConfig';
import { alertsQueue } from '../../queue/queues';
import { RugDetectors } from '../risk/RugDetectors';
import { PollingScheduler } from '../pollingScheduler/PollingScheduler';

export class AlphaScoreEngine {
  /**
   * Calculate the final Alpha Score (0-100) for a token and trigger alerts if appropriate.
   */
  public async calculateScore(mint: string): Promise<number | null> {
    try {
      const token = await Token.findOne({ mint });
      if (!token) {
        logger.warn(`[ALPHA_SCORE_ENGINE] Token not found for scoring: ${mint}`);
        return null;
      }

      const sysConfig = await getSystemConfig();
      const rugScore = token.riskScore || 0;

      // 1. Enforce Kill Switch
      const killThreshold = sysConfig.rugScoreKillThreshold || 70;
      if (rugScore > killThreshold) {
        logger.info(`[ALPHA_SCORE_ENGINE] Rug probability (${rugScore}%) exceeds kill threshold (${killThreshold}%). Score set to 0.`);
        token.alphaScore = 0;
        await token.save();
        PollingScheduler.cancelReanalysis(mint);
        return 0;
      }

      // 2. Load dynamic scoring weights
      const weights = await ScoreWeightsManager.getWeights();

      // 3. Compute positive factors (each 0.0 - 1.0)
      
      // Factor A: Wallet Quality
      const uniqueBuyers = await Trade.distinct('wallet', { mint, side: 'buy' });
      let walletQuality = 0.3; // Default/baseline
      if (uniqueBuyers.length > 0) {
        const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueBuyers } });
        if (smartWallets.length > 0) {
          const sumScores = smartWallets.reduce((sum, w) => sum + (w.entryScore || 50), 0);
          walletQuality = (sumScores / smartWallets.length) / 100;
        }
      }

      // Factor B: Buy Velocity (normalized: 50 buys/60s = 1.0)
      const buyVelocity = Math.min(1.0, (token.buyVelocity || 0) / 50);

      // Factor C: Liquidity Growth (delta % in 5min, cap at 1.0)
      let liquidityGrowth = 0.0;
      if (token.metrics && token.metrics.length > 1) {
        // Find snapshot from approx 5 minutes ago
        const fiveMinAgo = Date.now() - 5 * 60 * 1000;
        let oldSnapshot = token.metrics[0];
        
        // Find the closest metrics snapshot to 5 min ago
        let minDiff = Math.abs(token.metrics[0].timestamp.getTime() - fiveMinAgo);
        for (const m of token.metrics) {
          const diff = Math.abs(m.timestamp.getTime() - fiveMinAgo);
          if (diff < minDiff) {
            minDiff = diff;
            oldSnapshot = m;
          }
        }
        
        const oldLiq = oldSnapshot.liquidity || 4500;
        const currentLiq = token.liquidity || 4500;
        const growth = oldLiq > 0 ? (currentLiq - oldLiq) / oldLiq : 0;
        liquidityGrowth = Math.max(0, Math.min(1.0, growth));
      }

      // Factor D: Holder Distribution (Inverted Gini/top 3 concentration)
      const trades = await Trade.find({ mint }).sort({ timestamp: 1 });
      const balances: Record<string, number> = {};
      for (const t of trades) {
        if (!balances[t.wallet]) balances[t.wallet] = 0;
        if (t.side === 'buy') {
          balances[t.wallet] += t.amountToken;
        } else {
          balances[t.wallet] -= t.amountToken;
        }
      }
      const sortedBalances = Object.values(balances).filter(b => b > 0.01).sort((a, b) => b - a);
      const top3Sum = sortedBalances.slice(0, 3).reduce((sum, val) => sum + val, 0);
      const top3Ratio = top3Sum / 1000000000;
      const holderDistribution = Math.max(0, 1 - top3Ratio);

      // Factor E: Momentum (Acceleration normalized: -10 to +10 acceleration scaled to 0 to 1)
      const momentumNormalized = Math.max(0, Math.min(1.0, ((token.momentum || 0) + 10) / 20));

      // Factor F & G: Narrative & Market Conditions (V1 Stubs)
      const narrative = 0.5;
      const marketConditions = 0.5;

      const positiveScore = 
        (walletQuality * weights.walletQuality) +
        (buyVelocity * weights.buyVelocity) +
        (liquidityGrowth * weights.liquidityGrowth) +
        (holderDistribution * weights.holderDistribution) +
        (momentumNormalized * weights.momentum) +
        (narrative * weights.narrative) +
        (marketConditions * weights.marketConditions);

      const baseScore = positiveScore * 100;

      // 4. Compute Penalties
      const washScoreRatio = await RugDetectors.washTrading(mint);
      const creatorConcentrationRatio = await RugDetectors.creatorConcentration(mint, token.creator);

      const penaltyRug = (rugScore / 100) * 40;
      const penaltyWash = washScoreRatio * 25;
      const penaltyCreator = creatorConcentrationRatio * 20;
      const totalPenalty = penaltyRug + penaltyWash + penaltyCreator;

      const finalScore = Math.round(Math.max(0, baseScore - totalPenalty));

      // Save final score to MongoDB
      token.alphaScore = finalScore;
      await token.save();

      logger.info(`[ALPHA_SCORE_ENGINE] Token ${token.symbol} Alpha Score: ${finalScore} (Base: ${baseScore.toFixed(1)}, Penalty: ${totalPenalty.toFixed(1)})`);

      // Update reanalysis interval based on new score
      PollingScheduler.reschedule(mint, finalScore);

      // 5. Alert Triggering & Cooldown Evaluation
      // Standard: alphaScore >= minAlphaScoreForAlert AND rugScore <= maxRugProbForAlert
      // Emergency: alphaScore >= emergencyAlphaThreshold
      const minAlertScore = sysConfig.minAlphaScoreForAlert || 71;
      const maxAlertRug = sysConfig.maxRugProbForAlert || 35;
      const emergencyThreshold = sysConfig.emergencyAlphaThreshold || 86;

      const meetsStandard = finalScore >= minAlertScore && rugScore <= maxAlertRug;
      const meetsEmergency = finalScore >= emergencyThreshold;

      if (meetsStandard || meetsEmergency) {
        // Evaluate cooldown: max 1 alert per token every 5 minutes
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
        const recentAlert = await Alert.findOne({
          tokenMint: mint,
          createdAt: { $gte: fiveMinutesAgo }
        });

        if (!recentAlert) {
          logger.info(`[ALPHA_SCORE_ENGINE] Alert threshold met for ${token.symbol} (${mint}). Queueing Telegram alert.`);
          
          const alertType = meetsEmergency ? 'early_alpha' : 'momentum_surge';
          
          const alertDoc = new Alert({
            tokenMint: mint,
            alertType,
            scoreSnapshot: {
              alphaScore: finalScore,
              riskScore: rugScore,
              buyVelocity: token.buyVelocity || 0,
              smartMoneyCount: uniqueBuyers.length,
            },
            telegramSent: false,
            createdAt: new Date(),
          });
          await alertDoc.save();

          // Enqueue job to alert worker
          await alertsQueue.add('send-telegram-alert', {
            alertId: alertDoc._id.toString()
          });
        } else {
          logger.debug(`[ALPHA_SCORE_ENGINE] Alert suppressed due to cooldown for ${token.symbol}`);
        }
      }

      return finalScore;
    } catch (error: any) {
      logger.error(`[ALPHA_SCORE_ENGINE] Error calculating score for ${mint}:`, error.message);
      return null;
    }
  }
}
