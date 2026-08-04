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
        if (bd.recycledDeployer && bd.recycledDeployer >= 0.7) {
          blockReason = 'RECYCLED_DEPLOYER';
        } else if (bd.fakeLiquidity && bd.fakeLiquidity >= 0.7) {
          blockReason = 'FAKE_LIQUIDITY';
        } else if (bd.bundledSupply && bd.bundledSupply >= 0.7) {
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

      // ───────────────────────────────────────────────────────────────────────
      // CAPA 1 — Sniper Filter (Bypass ML) — TWO-GATE SYSTEM
      // Gate 1 (Pure Organic):  HHI<0.15 + zero sells → máxima confianza
      // Gate 2 (Active Organic): uniqueBuyers>=5 + creator no vendió → buena confianza
      // HHI & creatorSells are pre-computed by RiskEngine in token.riskBreakdown (no Trade query)
      // Respaldado por backtesting masivo de 53 alertas (win rate 16%→44%)
      // ───────────────────────────────────────────────────────────────────────
      const ageMs = Date.now() - (token.firstSeenAt || new Date()).getTime();
      const bundledSup = bd?.bundledSupply || 0;
      const recDeployer = bd?.recycledDeployer || 0;
      const fakeMom = bd?.fakeMomentum || 0;
      const creator = token.creator || '';
      
      // Read HHI and creatorSells from riskBreakdown (pre-computed by RiskEngine lightweight pack)
      const hhi = bd?.buyerHHI ?? 1.0;
      const creatorSells = bd?.creatorSells ?? 0;

      // Lightweight queries for trade count and unique buyers (index-only, no full scan)
      const tradeCount = await Trade.countDocuments({ mint });
      let uniqueBuyers = 0;
      let sellCount = 0;
      if (tradeCount >= 5) {
        const buyers = await Trade.distinct('wallet', { mint, side: 'buy' });
        uniqueBuyers = buyers.length;
        const sells = await Trade.countDocuments({ mint, side: 'sell' });
        sellCount = sells;
      }

      // ── Two-Gate Decision ──
      const isPureOrganic = hhi < 0.15 && sellCount === 0;           // Tier 1: distribución perfecta, sin ventas
      const isActiveOrganic = uniqueBuyers >= 5 && creatorSells === 0; // Tier 2: 5+ compradores, creador limpio

      const isShadowSniperSignal = ageMs > 60000 &&
                                    ageMs <= 120000 &&
                                    (isPureOrganic || isActiveOrganic) &&
                                    bundledSup < 0.2 &&
                                    recDeployer === 0 &&
                                    fakeMom < 0.7 &&
                                    tradeCount >= 5;

      if (isShadowSniperSignal) {
        const gate = isPureOrganic ? 'PURE_ORGANIC' : 'ACTIVE_ORGANIC';
        logger.info(`[SHADOW_SNIPER] 👻 SHADOW SNIPER (120s) candidate detected for ${token.symbol} (${mint}) | Gate=${gate} HHI=${hhi.toFixed(3)} sells=${sellCount} buyers=${uniqueBuyers} age=${(ageMs/1000).toFixed(1)}s`);
        
        try {
          let trace = await DecisionTrace.findOne({ token: mint });
          if (!trace) {
            const shadowSnapshot: ISnapshot = {
              rawScore: 95,
              finalScore: 95,
              timestamp: new Date(),
              features: {
                walletScore: 1, qualityScore: 1, momentumScore: 1, socialScore: 1,
                liquidityScore: 1, distributionScore: 1, marketCapScore: 1
              },
              gates: { momentumPassed: true, walletPassed: true, rugPassed: true, liquidityPassed: true },
              thresholds: { earlyThreshold: 40, hcThreshold: 70 },
              regime: 'SHADOW_120S',
              rejectReasons: []
            };

            trace = new DecisionTrace({
              token: mint,
              timestamp: new Date(),
              needsRoiResolution: true,
              first: shadowSnapshot,
              best: shadowSnapshot,
              last: shadowSnapshot,
              firstSignalGenerated: 'high',
              highestSignalReached: 'high',
              marketcapAtDecision: token.marketcap || 0,
              tokenAgeAtDecisionMs: ageMs,
              liquidityAtDecision: token.liquidity || 0,
              uniqueBuyersAtDecision: uniqueBuyers,
              isShadowSignal: true,
              shadowSignalType: 'sniper_120s',
              riskTier: 'LOW'
            });
            await trace.save();
          } else {
            trace.isShadowSignal = true;
            trace.shadowSignalType = 'sniper_120s';
            await trace.save();
          }
        } catch (shadowErr: any) {
          logger.error(`[SHADOW_SNIPER] Failed to record shadow trace: ${shadowErr.message}`);
        }
      }

      const isSniperSignal = ageMs >= 20000 &&          // Mínimo 20s de vida (suficiente para ver actividad real)
                             ageMs <= 120000 &&          // Máximo 120s (ventana ampliada a 120s)
                             (isPureOrganic || isActiveOrganic) && // Two-gate: Pure OR Active Organic
                             bundledSup < 0.2 &&         // Sin bundle masivo
                             recDeployer === 0 &&        // Creador sin historial de rug
                             fakeMom < 0.7 &&            // Sin momentum falso
                             tradeCount >= 5;            // Al menos 5 trades reales

      if (isSniperSignal) {
        const gate = isPureOrganic ? 'PURE_ORGANIC' : 'ACTIVE_ORGANIC';
        logger.info(`[ALPHA_SCORE_ENGINE] 🎯 SNIPER BYPASS [${gate}] triggered for ${token.symbol} (${mint}) | HHI=${hhi.toFixed(3)} sells=${sellCount} buyers=${uniqueBuyers} creatorSells=${creatorSells}`);
        
        let redisLockAcquired = false;
        const lockKey = `lock:alert:${mint}`;
        let shouldCheckAlert = true;
        try {
          const redis = QueueManager.getRedisConnection();
          const lockVal = await redis.set(lockKey, 'locked', 'PX', 5000, 'NX');
          if (lockVal === 'OK') redisLockAcquired = true;
        } catch (e: any) {
          logger.error(`[ALPHA_SCORE_ENGINE] Redis lock error for ${mint}: ${e.message}`);
        }
        if (shouldCheckAlert) {
          try {
            const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
            const recentAlert = await Alert.findOne({ tokenMint: mint, engineVersion: 'shadow_v2', createdAt: { $gte: fiveMinutesAgo } }).lean();
            
            if (!recentAlert) {
              const finalScore = 99;
              const positionSize = 0.15; // Max Kelly
              const attemptCommit = await SignalThrottler.attemptCommit(mint, finalScore, token.symbol, 'safe_early');
              
              if (attemptCommit) {
                const alertDoc = new Alert({
                  tokenMint: mint,
                  alertType: 'safe_early',
                  scoreSnapshot: {
                    alphaScore: finalScore, riskScore: 1, buyVelocity: token.buyVelocity || 0,
                    smartMoneyCount: 0, positionSize: positionSize, marketScore: 500
                  },
                  marketcapAtAlert: token.marketcap || 0,
                  telegramSent: false,
                  createdAt: new Date(),
                  isShadow: false,
                  engineVersion: 'shadow_v2',
                  engineName: 'shadow_v2'
                });
                await alertDoc.save();
                alertDocSaved = alertDoc; 

                try {
                  const { ExecutionEngine } = await import('./ExecutionEngine');
                  await ExecutionEngine.openTrade(alertDoc, token, 0.5, 0.5, 0.2, 'NORMAL');
                } catch (e: any) {
                  logger.error(`[ALPHA_SCORE_ENGINE] ExecutionEngine.openTrade failed for ${token.symbol || mint}: ${e.message}`, e.stack);
                }

                await alertsQueue.add('send-telegram-alert', { alertId: alertDoc._id.toString() });
              }
            }
          } finally {
            if (redisLockAcquired) {
              try {
                const redis = QueueManager.getRedisConnection();
                await redis.del(lockKey);
              } catch (e: any) {
                logger.warn(`[ALPHA_SCORE_ENGINE] Failed to release Redis lock ${lockKey}: ${e.message}`);
              }
            }
          }
        }
        
        token.alphaScore = 99;
        token.riskScore = 1;
        await token.save();
        return 99; // Short-circuit, no ML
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

      // Sniper Filter moved to Capa 1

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
