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
import { MetricsCollector } from '../../shared/metrics';
import { EntropyLayer } from './EntropyLayer';

export class AlphaScoreEngine {
  /**
   * Calculate the final Alpha Score (0-100) for a token and trigger alerts if appropriate.
   * Version 3: Stateful Quantitative HFT-Grade Inference Engine
   */
  public async calculateScore(mint: string): Promise<number | null> {
    try {
      MetricsCollector.incrementAlphaEvaluated();
      const token = await Token.findOne({ mint });
      if (!token) {
        logger.warn(`[ALPHA_SCORE_ENGINE] Token not found for scoring: ${mint}`);
        return null;
      }

      const sysConfig = await getSystemConfig();
      const rugScore = token.riskScore || 0;

      // ───────────────────────────────────────────────────────────────────────
      // Capa 0 Gating con Explicabilidad y Snapshot
      // ───────────────────────────────────────────────────────────────────────
      const bd = token.riskBreakdown;
      if (bd) {
        let blockReason: 'RECYCLED_DEPLOYER' | 'FAKE_LIQUIDITY' | 'BUNDLED_SUPPLY' | undefined;
        
        if (bd.recycledDeployer && bd.recycledDeployer >= 1.0) {
          blockReason = 'RECYCLED_DEPLOYER';
        } else if (bd.fakeLiquidity && bd.fakeLiquidity >= 1.0) {
          blockReason = 'FAKE_LIQUIDITY';
        } else if (bd.bundledSupply && bd.bundledSupply >= 1.0) {
          blockReason = 'BUNDLED_SUPPLY';
        }

        if (blockReason) {
          logger.info(`[ALPHA_SCORE_ENGINE] Token ${token.symbol} blocked by Hard Gating Capa 0: ${blockReason}`);
          MetricsCollector.incrementGatingBlocked();
          token.alphaScore = 0;
          token.blockReason = blockReason;
          token.blockSeverity = 1.0;
          token.blockSnapshot = {
            riskBreakdown: bd,
            buyVelocity: token.buyVelocity,
            momentum: token.momentum,
            marketcap: token.marketcap,
            liquidity: token.liquidity,
            holders: token.holders,
            timestamp: new Date()
          };
          token.riskVelocity = 0;
          token.alphaVelocity = 0;
          await token.save();
          PollingScheduler.cancelReanalysis(mint);
          return 0;
        }
      }

      // Enforce Hard Kill Switch threshold
      const hardKillThreshold = sysConfig.rugScoreHardKill ?? 90;
      if (rugScore > hardKillThreshold) {
        logger.info(`[ALPHA_SCORE_ENGINE] Rug probability (${rugScore}%) exceeds hard kill threshold (${hardKillThreshold}%). Score set to 0.`);
        MetricsCollector.incrementHardKillBlocked();
        token.alphaScore = 0;
        token.riskVelocity = 0;
        token.alphaVelocity = 0;
        await token.save();
        PollingScheduler.cancelReanalysis(mint);
        return 0;
      }

      // Load dynamic scoring weights
      const weights = await ScoreWeightsManager.getWeights();

      // Compute raw positive factors (each 0.0 - 1.0)
      
      // Factor A: Wallet Quality (NULL-aware con peso dinámico)
      const uniqueBuyers = await Trade.distinct('wallet', { mint, side: 'buy' });
      let walletQuality: number | null = null;
      let smartMoneyCount = 0;
      if (uniqueBuyers.length > 0) {
        const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueBuyers } });
        smartMoneyCount = smartWallets.length;
        if (smartWallets.length > 0) {
          const sumScores = smartWallets.reduce((sum, w) => sum + (w.entryScore || 50), 0);
          walletQuality = (sumScores / smartWallets.length) / 100;
        }
      }

      // Factor B: Buy Velocity (log-scale)
      const buyVelocityNormalized = Math.min(1.0, Math.log(1 + (token.buyVelocity || 0)) / Math.log(1 + 50));

      // Factor C: Order Imbalance Pressure (replacing liquidityGrowth weight)
      // OIP = (buyVolSOL - sellVolSOL) / totalVolSOL
      const recentTrades = await Trade.find({ 
        mint, 
        timestamp: { $gte: new Date(Date.now() - 5 * 60 * 1000) } 
      });
      let buyVolSol = 0, sellVolSol = 0;
      for (const t of recentTrades) {
        if (t.side === 'buy') buyVolSol += t.amountSol;
        else sellVolSol += t.amountSol;
      }
      const totalVol = buyVolSol + sellVolSol;
      const orderImbalance = totalVol > 0 
        ? 0.5 + 0.5 * ((buyVolSol - sellVolSol) / totalVol)
        : 0.5;

      // Factor D: Holder Distribution (Shannon Entropy)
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
      const activeBalances = Object.values(balances).filter(b => b > 0.01);
      const totalHeld = activeBalances.reduce((sum, b) => sum + b, 0);
      let holderDistribution = 0.5; // default para 0-1 holders
      if (activeBalances.length >= 2 && totalHeld > 0) {
        let entropy = 0;
        for (const bal of activeBalances) {
          const p = bal / totalHeld;
          if (p > 0) entropy -= p * Math.log(p);
        }
        const maxEntropy = Math.log(activeBalances.length);
        holderDistribution = maxEntropy > 0 ? entropy / maxEntropy : 0;
      }

      // Factor E: Momentum (Acceleration normalized via hyperbolic tangent, shifted baseline)
      const rawMomentum = token.momentum || 0;
      const momentumNormalized = Math.max(0, Math.min(1.0, Math.tanh(0.3 * rawMomentum)));

      // Factor F & G: Narrative & Market Conditions (V1 Stubs)
      const narrative = 0.5;
      const marketConditions = 0.5;

      // ───────────────────────────────────────────────────────────────────────
      // Decaimiento Estructural con Vidas Medias Diferenciadas
      // ───────────────────────────────────────────────────────────────────────
      const ageMs = Date.now() - token.firstSeenAt.getTime();
      const hQuality = sysConfig.walletQualityHalfLifeMs ?? 3600000;
      const hLiquidity = sysConfig.liquidityHalfLifeMs ?? 900000;
      const hHolder = sysConfig.holderDistHalfLifeMs ?? 14400000;

      const decayQuality = Math.pow(2, -ageMs / hQuality);
      const decayLiquidity = Math.pow(2, -ageMs / hLiquidity);
      const decayHolder = Math.pow(2, -ageMs / hHolder);

      const walletQualityDecayed = walletQuality !== null ? walletQuality * decayQuality : 0;
      const orderImbalanceDecayed = orderImbalance * decayLiquidity;
      const holderDistributionDecayed = holderDistribution * decayHolder;

      // Dynamic weight redistribution when walletQuality has no data
      let activeWeights = { ...weights };
      if (walletQuality === null) {
        const redistributed = weights.walletQuality;
        const remainingSum = 1.0 - redistributed;
        if (remainingSum > 0) {
          for (const key of Object.keys(activeWeights) as (keyof typeof activeWeights)[]) {
            if (key !== 'walletQuality') {
              activeWeights[key] = activeWeights[key] + (activeWeights[key] / remainingSum) * redistributed;
            }
          }
        }
        activeWeights.walletQuality = 0;
      }

      const positiveScore = 
        (walletQualityDecayed * activeWeights.walletQuality) +
        (buyVelocityNormalized * activeWeights.buyVelocity) +
        (orderImbalanceDecayed * activeWeights.liquidityGrowth) +
        (holderDistributionDecayed * activeWeights.holderDistribution) +
        (momentumNormalized * activeWeights.momentum) +
        (narrative * activeWeights.narrative) +
        (marketConditions * activeWeights.marketConditions);

      // ───────────────────────────────────────────────────────────────────────
      // Capa de Entropía (Anomaly / Surprise Boost)
      // ───────────────────────────────────────────────────────────────────────
      let entropyBoost = 0;
      const lambda = sysConfig.entropyBoostLambda ?? 0.15;
      const minSurprise = sysConfig.entropyMinSurprise ?? 1.0;
      const windowSize = sysConfig.entropyWindowSize ?? 500;

      if (lambda > 0) {
        const featuresToTrack = {
          buyVelocity: buyVelocityNormalized,
          orderImbalance: orderImbalance,
          holderEntropy: holderDistribution,
          momentum: momentumNormalized
        };

        let surpriseSum = 0;
        const featureWeight = 0.25;

        for (const [name, val] of Object.entries(featuresToTrack)) {
          const surprise = await EntropyLayer.updateAndGetSurprise(name, val, windowSize);
          if (surprise >= minSurprise) {
            surpriseSum += featureWeight * surprise;
          }
        }
        entropyBoost = surpriseSum;
      }

      const combinedPositiveScore = Math.min(1.0, positiveScore + (lambda * entropyBoost));

      // ───────────────────────────────────────────────────────────────────────
      // Escalar de Riesgo de Mercado Unificado (ρ = 1 - p̂)
      // ───────────────────────────────────────────────────────────────────────
      let p_hat = 0.5; // Prior default survival rate (50%)
      try {
        const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
        const recentAlerts = await Alert.find({
          createdAt: { $gte: sixHoursAgo },
          'roiSnapshots.roi1h': { $exists: true }
        });
        
        const n = recentAlerts.length;
        const alpha = 2; // Laplace smoothing parameter
        
        if (n >= 1) {
          const survivors = recentAlerts.filter(a => (a.roiSnapshots?.roi1h ?? 0) > -90).length;
          p_hat = (survivors + alpha) / (n + 2 * alpha);
        }
      } catch (err: any) {
        logger.warn(`[ALPHA_SCORE_ENGINE] Dynamic gamma calc failed: ${err.message}`);
      }

      const rho = Math.max(0.0, Math.min(1.0, 1.0 - p_hat));

      // ───────────────────────────────────────────────────────────────────────
      // Prior Bayesiano Estructural (Cold Start Adaptativo)
      // ───────────────────────────────────────────────────────────────────────
      const w_empirical = Math.min(1.0, ageMs / (5 * 60 * 1000)); // 1.0 after 5 minutes
      const R_prior = 0.20 + (0.40 * rho);
      const R_empirical = rugScore / 100;
      const R_raw = (w_empirical * R_empirical) + ((1 - w_empirical) * R_prior);

      // ───────────────────────────────────────────────────────────────────────
      // Calibración Sigmoide Directa de Riesgo (R_calibrated)
      // ───────────────────────────────────────────────────────────────────────
      const kSigmoid = sysConfig.riskSigmoidSensitivity ?? 8;
      const x0 = sysConfig.riskSigmoidCenter ?? 0.45;
      const R_calibrated = Math.max(0, Math.min(1.0, 1 / (1 + Math.exp(-kSigmoid * (R_raw - x0)))));

      // ───────────────────────────────────────────────────────────────────────
      // Gamma Bayesiano Adaptativo Clamped [0.8, 4.5]
      // ───────────────────────────────────────────────────────────────────────
      const baseGamma = sysConfig.riskGamma ?? 2.0;
      const rawGamma = baseGamma * (0.75 + rho);
      const dynamicGamma = Math.max(0.8, Math.min(4.5, rawGamma));

      // Compute final multiplicative risk-adjusted score
      const finalScore = Math.round(100 * combinedPositiveScore * Math.pow(1 - R_calibrated, dynamicGamma));

      // ───────────────────────────────────────────────────────────────────────
      // Memoria de Estado y Cálculo de Velocidades de Primer Orden
      // ───────────────────────────────────────────────────────────────────────
      let dR_dt = 0;
      let dAlpha_dt = 0;

      if (token.metrics && token.metrics.length > 0) {
        const lastMetric = token.metrics[token.metrics.length - 1];
        const timeDiffSec = (Date.now() - lastMetric.timestamp.getTime()) / 1000;
        
        if (timeDiffSec > 0) {
          const prevR = lastMetric.riskScore ?? 0;
          const prevAlpha = lastMetric.alphaScore ?? 0;
          
          dR_dt = ((rugScore - prevR) / (prevR + 1)) / timeDiffSec;
          dAlpha_dt = ((finalScore - prevAlpha) / (prevAlpha + 1)) / timeDiffSec;
        }
      }

      // Save state memory to Token document
      token.riskVelocity = dR_dt;
      token.alphaVelocity = dAlpha_dt;
      token.alphaScore = finalScore;
      
      // Update the current metrics snapshot if one exists
      if (token.metrics && token.metrics.length > 0) {
        const lastIndex = token.metrics.length - 1;
        token.metrics[lastIndex].alphaScore = finalScore;
        token.metrics[lastIndex].riskScore = rugScore;
      }

      await token.save();

      logger.info(
        `[ALPHA_SCORE_ENGINE] Token ${token.symbol} V3.5 calculated. ` +
        `Score: ${finalScore} (BaseM=${positiveScore.toFixed(3)}, EntropyBoost=${(lambda * entropyBoost).toFixed(3)}, CombinedM=${combinedPositiveScore.toFixed(3)}, R_calibrated=${R_calibrated.toFixed(3)}, ρ=${rho.toFixed(2)}, dAlpha/dt=${dAlpha_dt.toFixed(3)})`
      );

      // Update reanalysis interval based on new score
      PollingScheduler.reschedule(mint, finalScore);

      // Alert Triggering & Cooldown Evaluation
      const minAlertScore = sysConfig.minAlphaScoreForAlert || 40;
      const maxAlertRug = sysConfig.maxRugProbForAlert || 35;
      
      const meetsStandard = finalScore >= minAlertScore && rugScore <= maxAlertRug;

      if (finalScore >= minAlertScore) {
        MetricsCollector.incrementAlphaAboveThreshold();
      }

      if (finalScore >= minAlertScore && rugScore > maxAlertRug) {
        MetricsCollector.incrementRugBlocked();
      }

      if (meetsStandard) {
        // Evaluate cooldown: max 1 alert per token every 5 minutes
        const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
        const recentAlert = await Alert.findOne({
          tokenMint: mint,
          createdAt: { $gte: fiveMinutesAgo }
        });

        if (!recentAlert) {
          logger.info(`[ALPHA_SCORE_ENGINE] Alert threshold met for ${token.symbol} (${mint}). Queueing alert (Score: ${finalScore}).`);
          MetricsCollector.incrementSignalsGenerated();
          
          let alertType: 'radar' | 'early_alpha' | 'high_conviction' = 'radar';
          if (finalScore >= 55) alertType = 'high_conviction';
          else if (finalScore >= 48) alertType = 'early_alpha';
          
          const alertDoc = new Alert({
            tokenMint: mint,
            alertType,
            scoreSnapshot: {
              alphaScore: finalScore,
              riskScore: rugScore,
              momentumScore: Math.round(combinedPositiveScore * 100),
              buyVelocity: token.buyVelocity || 0,
              smartMoneyCount: smartMoneyCount,
            },
            marketcapAtAlert: token.marketcap || 0,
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
          MetricsCollector.incrementSignalsCooldown();
        }
      }

      return finalScore;
    } catch (error: any) {
      logger.error(`[ALPHA_SCORE_ENGINE] Error calculating score for ${mint}:`, error.message);
      return null;
    }
  }
}
