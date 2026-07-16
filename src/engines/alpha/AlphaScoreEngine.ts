import Token from '../../models/Token';
import Trade from '../../models/Trade';
import SmartWallet from '../../models/SmartWallet';
import Alert from '../../models/Alert';
import { logger } from '../../shared/logger';
import { getSystemConfig } from '../../models/SystemConfig';
import { alertsQueue } from '../../queue/queues';
import { QueueManager } from '../../queue/QueueManager';
import { PollingScheduler } from '../pollingScheduler/PollingScheduler';
import { MetricsCollector } from '../../shared/metrics';
import { MarketRegimeManager } from './MarketRegimeManager';
import DecisionTrace, { ISnapshot } from '../../models/DecisionTrace';
import { DefiLlamaStub } from '../../providers/DefiLlamaStub';
import { TimeSeriesFeatureExtractor } from './TimeSeriesFeatureExtractor';
import { ONNXInferenceEngine } from './ONNXInferenceEngine';
import { SignalThrottler } from './SignalThrottler';

export class AlphaScoreEngine {
  private static cachedSolPrice = 150;
  private static lastSolPriceFetch = 0;
  private static isFetchingSolPrice = false;

  private static async getCachedSolPrice(): Promise<number> {
    const now = Date.now();
    if (now - this.lastSolPriceFetch > 60 * 1000 && !this.isFetchingSolPrice) {
      this.isFetchingSolPrice = true;
      DefiLlamaStub.getMarketConditions()
        .then(conditions => {
          if (conditions && conditions.solPriceUsd) {
            this.cachedSolPrice = conditions.solPriceUsd;
            this.lastSolPriceFetch = Date.now();
            logger.info(`[ALPHA_SCORE_ENGINE] SOL price cache updated: $${this.cachedSolPrice}`);
          }
        })
        .catch(err => {
          logger.error(`[ALPHA_SCORE_ENGINE] Failed to update SOL price cache: ${err.message}`);
        })
        .finally(() => {
          this.isFetchingSolPrice = false;
        });
    }
    return this.cachedSolPrice;
  }

  /**
   * Calculates the V3.1 ML pipeline score for a token, runs multi-model inference,
   * performs dynamic position sizing (Kelly), and triggers execution signals.
   */
  public async calculateScore(mint: string): Promise<number | null> {
    const startTime = Date.now();
    let alertDocSaved: any = null;
    try {
      MetricsCollector.incrementAlphaEvaluated();
      const token = await Token.findOne({ mint });
      if (!token) {
        logger.warn(`[ALPHA_SCORE_ENGINE] Token not found for scoring: ${mint}`);
        return null;
      }

      if (!token.status || token.status === 'new') {
        token.status = 'candidate';
      }

      const sysConfig = await getSystemConfig();

      // ───────────────────────────────────────────────────────────────────────
      // CAPA 0 — Hard Gating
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
          token.status = 'dead_early';
          await token.save();
          PollingScheduler.cancelReanalysis(mint);
          return 0;
        }
      }

      const trades = await Trade.find({ mint }).sort({ timestamp: 1 }).lean();
      if (trades.length < 3) {
        logger.info(`[ALPHA_SCORE_ENGINE] Token ${token.symbol} (${mint}) has insufficient trades (${trades.length}) for TS extraction.`);
        return 0;
      }

      const solPriceUsd = await AlphaScoreEngine.getCachedSolPrice();

      // Smart money lookup
      const uniqueBuyerWallets = await Trade.distinct('wallet', { mint, side: 'buy' });
      const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueBuyerWallets } }).select('wallet').lean();
      const smartWalletsSet = new Set(smartWallets.map(w => w.wallet));

      // ───────────────────────────────────────────────────────────────────────
      // V3.1 ML Pipeline: Time Series Feature Extraction
      // ───────────────────────────────────────────────────────────────────────
      const featuresResult = await TimeSeriesFeatureExtractor.extractFeatures(
        token,
        trades,
        solPriceUsd,
        smartWalletsSet
      );

      // ───────────────────────────────────────────────────────────────────────
      // V3.1 ML Pipeline: Multi-Model Inference (TreeInferenceEngine)
      // ───────────────────────────────────────────────────────────────────────
      const modelInputs: Record<string, number> = {
        ofi_15s_slope: featuresResult.ofi_15s_slope,
        ofi_15s_volatility: featuresResult.ofi_15s_volatility,
        ofi_15s_persistence: featuresResult.ofi_15s_persistence,
        ofi_60s_slope: featuresResult.ofi_60s_slope,
        ofi_60s_volatility: featuresResult.ofi_60s_volatility,
        ofi_60s_persistence: featuresResult.ofi_60s_persistence,
        mc_slope: featuresResult.mc_slope,
        mc_curvature: featuresResult.mc_curvature,
        liq_slope: featuresResult.liq_slope,
        entropy_slope: featuresResult.entropy_slope,
        smart_money_ratio_final: featuresResult.smart_money_ratio_final,
        velocity_final: featuresResult.velocity_final
      };

      const modelResult = ONNXInferenceEngine.predict(modelInputs);
      const { pSurvival, expectedRoi, uncertainty, pMeta, execute } = modelResult;

      // ───────────────────────────────────────────────────────────────────────
      // V3.1 Dynamic Position Sizing (Uncertainty-Adjusted Kelly)
      // ───────────────────────────────────────────────────────────────────────
      const ev = pSurvival * expectedRoi - (1.0 - pSurvival) * 0.85;
      const rawKelly = ev / (uncertainty * uncertainty || 0.01);
      
      const minLiquidity = 5000;
      const k_l = 0.001;
      const phiLiq = 1 / (1 + Math.exp(-k_l * ((token.liquidity || 0) - minLiquidity)));
      const psiConf = pMeta;
      
      let positionSize = rawKelly * psiConf * phiLiq;
      // Clamp between 5% and 15% of capital allocation
      positionSize = Math.max(0.05, Math.min(0.15, positionSize));

      const finalScore = Math.round(pSurvival * 100);

      // Persist state to Token document
      token.alphaScore = finalScore;
      token.riskScore = Math.round((1 - pSurvival) * 100);
      token.lastUpdatedAt = new Date();

      if (token.metrics && token.metrics.length > 0) {
        const lastIndex = token.metrics.length - 1;
        token.metrics[lastIndex].alphaScore = finalScore;
        token.metrics[lastIndex].riskScore = token.riskScore;
      }

      await token.save();

      // ───────────────────────────────────────────────────────────────────────
      // Execution / Alert Triggering
      // ───────────────────────────────────────────────────────────────────────
      const ageMs = Date.now() - (token.firstSeenAt || new Date()).getTime();
      const entropy = featuresResult.snapshots[featuresResult.snapshots.length - 1]?.entropy || 0;
      const currentLiquidity = token.liquidity || 0;
      
      const currentVelocity = token.buyVelocity || 0;
      const currentMc = token.marketcap || 0;
      
      // Firma SAFE EARLY (Sobrevivientes Sólidos)
      const isSafeEarlySignal = ageMs >= 45000 && 
                                ageMs <= 120000 && 
                                currentLiquidity >= 8000 && 
                                currentVelocity >= 0.2 && 
                                currentVelocity <= 1.5 && 
                                currentMc >= 4000;

      if (isSafeEarlySignal) {
        let redisLockAcquired = false;
        const lockKey = `lock:alert:${mint}`;
        let shouldCheckAlert = true;
        try {
          const redis = QueueManager.getRedisConnection();
          const lockVal = await redis.set(lockKey, 'locked', 'PX', 5000, 'NX');
          if (lockVal === 'OK') {
            redisLockAcquired = true;
          } else {
            shouldCheckAlert = false;
            logger.info(`[ALPHA_SCORE_ENGINE] Alert check locked for token ${mint} due to concurrency.`);
          }
        } catch (lockErr: any) {
          logger.warn(`[ALPHA_SCORE_ENGINE] Redis lock acquisition failed, falling back without lock: ${lockErr.message}`);
        }

        if (shouldCheckAlert) {
          try {
            const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
            const recentAlert = await Alert.findOne({
              tokenMint: mint,
              engineVersion: 'shadow_v2',
              createdAt: { $gte: fiveMinutesAgo }
            });

            if (!recentAlert) {
              const attemptCommit = await SignalThrottler.attemptCommit(mint, finalScore, token.symbol, 'safe_early');
              if (!attemptCommit) {
                logger.info(`[ALPHA_SCORE_ENGINE] 🛑 Signal Throttled | ${token.symbol} (${mint}) | Score=${finalScore}`);
              } else {
                logger.info(
                  `[ALPHA_SCORE_ENGINE] 🔔 ML Signal Triggered | ${token.symbol} (${mint}) | ` +
                  `SurvivalProb=${pSurvival.toFixed(3)} expectedRoi=${expectedRoi.toFixed(3)} EV=${ev.toFixed(3)} Kelly=${positionSize.toFixed(3)}`
                );

                const alertDoc = new Alert({
                  tokenMint: mint,
                  alertType: 'safe_early',
                  scoreSnapshot: {
                    alphaScore: finalScore,
                    riskScore: token.riskScore,
                    buyVelocity: token.buyVelocity || 0,
                    smartMoneyCount: smartWallets.length,
                    positionSize: positionSize,
                    marketScore: Math.round(expectedRoi * 100)
                  },
                  marketcapAtAlert: token.marketcap || 0,
                  telegramSent: false,
                  createdAt: new Date(),
                  isShadow: false,
                  engineVersion: 'shadow_v2', // Tag V3.1
                  engineName: 'shadow_v2'
                });
                await alertDoc.save();
                alertDocSaved = alertDoc;
              }

              if (alertDocSaved) {
                // Save Feature Snapshot for Offline Attribution & Metrics
                try {
                  const FeatureSnapshot = require('../../models/FeatureSnapshot').default;
                  const featureSnap = new FeatureSnapshot({
                    mint,
                    alertId: alertDocSaved._id,
                    timestamp: new Date(),
                    finalScore: finalScore,
                    alertType: 'safe_early',
                    features: {
                      momentumScore: featuresResult.velocity_final / 15,
                      qualityScore: featuresResult.smart_money_ratio_final,
                      sustainabilityScore: featuresResult.entropy_slope,
                      retention: featuresResult.smart_money_ratio_final,
                      sellPressure: 0,
                      churn: 0,
                      organicGrowth: featuresResult.mc_slope,
                      devScore: featuresResult.smart_money_ratio_final,
                      smartMoneyCount: smartWallets.length,
                      devTrustScore: featuresResult.smart_money_ratio_final,
                      clusterTrustScore: 0,
                      velocity_30s_pct: featuresResult.velocity_final,
                      shannon_entropy: featuresResult.snapshots[featuresResult.snapshots.length - 1]?.entropy || 0,
                      smart_money_ratio: featuresResult.smart_money_ratio_final
                    }
                  });
                  await featureSnap.save();
                } catch (snapErr: any) {
                  logger.error(`[ALPHA_SCORE_ENGINE] Failed to save FeatureSnapshot: ${snapErr.message}`);
                }

                // Trigger dynamic purchase in ExecutionEngine
                try {
                  const { ExecutionEngine } = await import('./ExecutionEngine');
                  // ExecutionEngine internally checks alertDoc.scoreSnapshot.positionSize
                  await ExecutionEngine.openTrade(alertDocSaved, token, 0.5, 0.5, 0.2, 'NORMAL');
                } catch (execErr: any) {
                  logger.error(`[ALPHA_SCORE_ENGINE] Error opening execution trade: ${execErr.message}`);
                }

                await alertsQueue.add('send-telegram-alert', {
                  alertId: alertDocSaved._id.toString()
                });
              }
            }
          } finally {
            if (redisLockAcquired) {
              try {
                const redis = QueueManager.getRedisConnection();
                await redis.del(lockKey);
              } catch (unlockErr: any) {
                logger.error(`[ALPHA_SCORE_ENGINE] Failed to release Redis lock: ${unlockErr.message}`);
              }
            }
          }
        }
      }

      // ───────────────────────────────────────────────────────────────────────
      // Decision Tracing (Unbiased validation feedback loop)
      // ───────────────────────────────────────────────────────────────────────
      try {
        const currentSnapshot: ISnapshot = {
          rawScore: finalScore,
          finalScore: finalScore,
          timestamp: new Date(),
          features: {
            walletScore: featuresResult.smart_money_ratio_final,
            qualityScore: featuresResult.smart_money_ratio_final,
            momentumScore: featuresResult.velocity_final / 15,
            socialScore: featuresResult.smart_money_ratio_final,
            liquidityScore: token.liquidity ? Math.min(1.0, token.liquidity / 10000) : 0,
            distributionScore: featuresResult.snapshots[featuresResult.snapshots.length - 1]?.entropy / 5 || 0,
            marketCapScore: token.marketcap > 0 ? Math.min(1.0, Math.max(0, Math.log10(token.marketcap / 5000) / 3)) : 0
          },
          gates: {
            momentumPassed: featuresResult.velocity_final > 2,
            walletPassed: featuresResult.smart_money_ratio_final >= 0,
            rugPassed: pSurvival >= 0.5,
            liquidityPassed: (token.liquidity || 0) > 1000
          },
          thresholds: {
            earlyThreshold: 40,
            hcThreshold: 70
          },
          regime: 'NORMAL',
          rejectReasons: !execute ? ['ML_META_LABEL_REJECT' as any] : []
        };

        let trace = await DecisionTrace.findOne({ token: mint });
        if (!trace) {
          trace = new DecisionTrace({
            token: mint,
            timestamp: new Date(),
            needsRoiResolution: true,
            first: currentSnapshot,
            best: currentSnapshot,
            last: currentSnapshot,
            firstSignalGenerated: execute ? 'high' : 'none',
            highestSignalReached: execute ? 'high' : 'none',
            marketcapAtDecision: token.marketcap || 0,
            tokenAgeAtDecisionMs: ageMs,
            liquidityAtDecision: token.liquidity || 0,
            uniqueBuyersAtDecision: uniqueBuyerWallets.length,
            crossTokenCorrelation: 0,
            lateFpr: 0,
            walletOverlap: 0,
            marketMomentum: 0,
            riskGamma: sysConfig.riskGamma ?? 2.0,
            rugProbability: token.riskScore,
            riskTier: token.riskScore > 75 ? 'HIGH' : (token.riskScore > 40 ? 'MEDIUM' : 'LOW'),
            analysisLatencyMs: Date.now() - startTime,
            ageAtBestScoreMs: 0
          });
          if (alertDocSaved) {
            trace.alertId = alertDocSaved._id;
          }
          await trace.save();
        } else {
          trace.last = currentSnapshot;
          if (finalScore > trace.best.finalScore) {
            trace.best = currentSnapshot;
            trace.marketcapAtDecision = token.marketcap || 0;
            trace.tokenAgeAtDecisionMs = ageMs;
            trace.liquidityAtDecision = token.liquidity || 0;
            trace.riskTier = token.riskScore > 75 ? 'HIGH' : (token.riskScore > 40 ? 'MEDIUM' : 'LOW');
          }
          await trace.save();
        }
      } catch (traceErr: any) {
        logger.error(`[ALPHA_SCORE_ENGINE] Failed to save DecisionTrace: ${traceErr.message}`);
      }

      PollingScheduler.reschedule(mint, finalScore, token.status);
      return finalScore;
    } catch (error: any) {
      logger.error(`[ALPHA_SCORE_ENGINE] Error calculating score for ${mint}:`, error.message);
      return null;
    }
  }
}
