import Token from '../../models/Token';
import Trade from '../../models/Trade';
import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

export type MarketRegime = 'BULL' | 'NORMAL' | 'CHOP' | 'MANIPULATION' | 'MANIPULATION_CHOP';

export interface RegimeParameters {
  regime: MarketRegime;
  regimeMultiplier: number;
  alpha: number;
  beta: number;
  gamma: number;
  lambda_R: number;
  thresholdPromising: number;
  thresholdHighConviction: number;
  deepFetchDisabled: boolean;
  eventBumpIgnored: boolean;
  lowInfoOverlay: boolean;
  infoScoreInferred: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// State Machine thresholds are calibrated against the real distribution of
// finalScore = alphaScore * (1 - riskScore * 0.5), where alphaScore is
// dominated by momentumScore * 0.60. With momentum P99 ≈ 0.35-0.40 the
// achievable finalScore range in production is roughly 0.15–0.50.
// Thresholds were previously set for a theoretical [0,1] range and caused
// zero signal emission across all regimes.
// ─────────────────────────────────────────────────────────────────────────────
const paramsMap: Record<MarketRegime, Omit<RegimeParameters, 'lowInfoOverlay' | 'infoScoreInferred'>> = {
  BULL: {
    regime: 'BULL',
    regimeMultiplier: 1.05,
    alpha: 2.5,
    beta: 1.5,
    gamma: 3.5,
    lambda_R: 0.3,
    thresholdPromising:      0.28, // was 0.50
    thresholdHighConviction: 0.42, // was 0.70
    deepFetchDisabled: false,
    eventBumpIgnored: false,
  },
  NORMAL: {
    regime: 'NORMAL',
    regimeMultiplier: 1.0,
    alpha: 1.8,
    beta: 2.0,
    gamma: 2.8,
    lambda_R: 0.0,
    thresholdPromising:      0.32, // was 0.58
    thresholdHighConviction: 0.46, // was 0.78
    deepFetchDisabled: false,
    eventBumpIgnored: false,
  },
  CHOP: {
    regime: 'CHOP',
    regimeMultiplier: 0.85,
    alpha: 1.5,
    beta: 2.2,
    gamma: 2.5,
    lambda_R: -0.2,
    thresholdPromising:      0.34, // was 0.60
    thresholdHighConviction: 0.48, // was 0.80
    deepFetchDisabled: false,
    eventBumpIgnored: false,
  },
  MANIPULATION: {
    regime: 'MANIPULATION',
    regimeMultiplier: 0.60,
    alpha: 0.2,
    beta: 3.5,
    gamma: 1.0,
    lambda_R: -0.6,
    thresholdPromising:      0.40, // was 0.70
    thresholdHighConviction: 0.55, // was 0.90
    deepFetchDisabled: true,
    eventBumpIgnored: true,
  },
  MANIPULATION_CHOP: {
    regime: 'MANIPULATION_CHOP',
    regimeMultiplier: 0.75,
    alpha: 1.0,
    beta: 2.5,
    gamma: 1.8,
    lambda_R: -0.3,
    thresholdPromising:      0.36, // was 0.62
    thresholdHighConviction: 0.50, // was 0.83
    deepFetchDisabled: false,
    eventBumpIgnored: false,
  }
};

export class MarketRegimeManager {
  private static cachedParams: RegimeParameters | null = null;
  private static cacheTimestamp = 0;
  private static readonly CACHE_TTL_MS = 10000; // 10 seconds local cache for score engine

  private static cachedMetrics: any = null;
  private static metricsCacheTimestamp = 0;

  /**
   * Get active regime parameters from Redis (with local caching and chop fallback).
   */
  public static async getActiveParameters(): Promise<RegimeParameters> {
    const now = Date.now();
    if (this.cachedParams && (now - this.cacheTimestamp) < this.CACHE_TTL_MS) {
      return this.cachedParams;
    }

    try {
      const redis = QueueManager.getRedisConnection();
      const raw = await redis.get('pulse:macro:regime');
      if (raw) {
        const parsed = JSON.parse(raw) as RegimeParameters;
        this.cachedParams = parsed;
        this.cacheTimestamp = now;
        return parsed;
      }
    } catch (err: any) {
      logger.error('[REGIME_MANAGER] Error reading regime from Redis:', err.message);
    }

    // Default Fallback
    return {
      ...paramsMap.CHOP,
      lowInfoOverlay: false,
      infoScoreInferred: 1.0
    };
  }

  /**
   * Get active macro metrics from Redis with local caching (10s TTL).
   */
  public static async getActiveMetrics(): Promise<{
    crossTokenCorrelation: number;
    lateFpr: number;
    walletOverlap: number;
    marketMomentum: number;
    volumeTrend: number;
  }> {
    const now = Date.now();
    if (this.cachedMetrics && (now - this.metricsCacheTimestamp < 10000)) {
      return this.cachedMetrics;
    }
    try {
      const redis = QueueManager.getRedisConnection();
      const raw = await redis.get('pulse:macro:metrics');
      if (raw) {
        this.cachedMetrics = JSON.parse(raw);
        this.metricsCacheTimestamp = now;
        return this.cachedMetrics;
      }
    } catch (err: any) {
      logger.error('[REGIME_MANAGER] Failed to get macro metrics from Redis:', err.message);
    }
    return {
      crossTokenCorrelation: 0,
      lateFpr: 0,
      walletOverlap: 0,
      marketMomentum: 0,
      volumeTrend: 0
    };
  }

  /**
   * Update market regime classification based on macroaggregates.
   * Runs inside the periodic cron.
   */
  public static async updateRegime(): Promise<MarketRegime> {
    logger.info('[REGIME_MANAGER] Running market regime classification...');
    try {
      const redis = QueueManager.getRedisConnection();
      
      // 1. Fetch active tokens
      const activeTokens = await Token.find({
        status: { $in: ['candidate', 'promising', 'high_conviction_candidate'] }
      }).lean();

      const n = activeTokens.length;
      if (n === 0) {
        logger.info('[REGIME_MANAGER] No active tokens found. Keeping default CHOP regime.');
        await this.setRegimeDirect('CHOP', false, 1.0);
        return 'CHOP';
      }

      // 2. Compute Momentum aggregates
      const momentumScores = activeTokens.map(t => t.momentumScore ?? 0);
      const meanM = momentumScores.reduce((a, b) => a + b, 0) / n;
      const varianceM = momentumScores.reduce((a, b) => a + Math.pow(b - meanM, 2), 0) / n;
      const stdDevM = Math.sqrt(varianceM);
      let skewM = 0;
      let kurtM = 0;
      if (stdDevM > 0) {
        skewM = momentumScores.reduce((a, b) => a + Math.pow((b - meanM) / stdDevM, 3), 0) / n;
        kurtM = momentumScores.reduce((a, b) => a + Math.pow((b - meanM) / stdDevM, 4), 0) / n - 3.0;
      }

      // 3. Compute Volume trend
      const currentVol = activeTokens.reduce((a, b) => a + (b.metrics && b.metrics.length > 0 ? b.metrics[b.metrics.length - 1].volume : 0), 0);
      const prevVol = activeTokens.reduce((a, b) => a + (b.metrics && b.metrics.length > 1 ? b.metrics[b.metrics.length - 2].volume : 0), 0);
      const volumeTrend = currentVol - prevVol;

      // 4. Compute synchronized spikes
      const spikeCount = activeTokens.filter(t => 
        (t.buyVelocity || 0) > 15 || 
        (t.metrics && t.metrics.length > 0 && t.metrics[t.metrics.length - 1].volume > 10)
      ).length;
      const pctSpikes = spikeCount / n;

      // 5. Compute wallet overlap/reuse (last 15 minutes)
      const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
      const recentTrades = await Trade.find({ timestamp: { $gte: fifteenMinsAgo } }, { wallet: 1, mint: 1 }).lean();
      
      const walletToTokens = new Map<string, Set<string>>();
      for (const t of recentTrades) {
        if (!walletToTokens.has(t.wallet)) {
          walletToTokens.set(t.wallet, new Set());
        }
        walletToTokens.get(t.wallet)!.add(t.mint);
      }
      const totalUniqueWallets = walletToTokens.size;
      const multiTokenWallets = Array.from(walletToTokens.values()).filter(s => s.size >= 2).length;
      const walletOverlapRatio = totalUniqueWallets > 0 ? multiTokenWallets / totalUniqueWallets : 0;
      const newWalletRatio = totalUniqueWallets > 0 ? totalUniqueWallets / (recentTrades.length + 0.1) : 1.0;

      // 6. Compute Pearson cross-token volume correlation
      let crossTokenCorrelation = 0;
      try {
        const validTokens = activeTokens.filter(t => t.metrics && t.metrics.length >= 5);
        if (validTokens.length >= 2) {
          const steps = 5;
          const globalVolSeries = new Array(steps).fill(0);
          for (let step = 0; step < steps; step++) {
            for (const t of validTokens) {
              const metricIndex = t.metrics.length - steps + step;
              globalVolSeries[step] += t.metrics[metricIndex].volume || 0;
            }
          }
          
          let totalCorr = 0;
          let countCorr = 0;
          for (const t of validTokens) {
            const tokenVolSeries = new Array(steps).fill(0);
            for (let step = 0; step < steps; step++) {
              const metricIndex = t.metrics.length - steps + step;
              tokenVolSeries[step] = t.metrics[metricIndex].volume || 0;
            }
            
            const r = this.pearsonCorrelation(tokenVolSeries, globalVolSeries);
            if (!isNaN(r)) {
              totalCorr += r;
              countCorr++;
            }
          }
          crossTokenCorrelation = countCorr > 0 ? (totalCorr / countCorr) : 0;
        }
      } catch (corrErr: any) {
        logger.warn(`[REGIME_MANAGER] Error calculating crossTokenCorrelation: ${corrErr.message}`);
      }

      // 7. Fetch late FPR metric from Redis
      const progressionsLateTotal = await redis.get('pulse:metrics:progressions_late_total').catch(() => '0');
      const falseProgressionsLate = await redis.get('pulse:metrics:false_progressions_late').catch(() => '0');
      const pLate = parseInt(progressionsLateTotal || '0', 10);
      const fLate = parseInt(falseProgressionsLate || '0', 10);
      const lateFpr = pLate > 0 ? (fLate / pLate) * 100 : 0;

      // 8. Regime classification logic
      let proposedRegime: MarketRegime = 'CHOP';
      if (walletOverlapRatio > 0.35 || pctSpikes > 0.45 || (crossTokenCorrelation > 0.75 && pctSpikes > 0.30)) {
        proposedRegime = 'MANIPULATION';
      } else if (
        (walletOverlapRatio > 0.20 && walletOverlapRatio <= 0.35) || 
        (pctSpikes > 0.25 && pctSpikes <= 0.45) || 
        lateFpr > 35 || 
        (crossTokenCorrelation > 0.55 && pctSpikes > 0.20)
      ) {
        proposedRegime = 'MANIPULATION_CHOP';
      } else if (meanM > 0.4 && volumeTrend > 0 && walletOverlapRatio < 0.15 && lateFpr < 20 && pctSpikes <= 0.15) {
        proposedRegime = 'BULL';
      } else if (meanM > 0.25 && volumeTrend >= 0 && walletOverlapRatio < 0.20 && lateFpr < 30 && pctSpikes <= 0.20) {
        proposedRegime = 'NORMAL';
      }

      // 8.1. Signal Sufficiency Layer (SSL) Calculations
      const N_T = recentTrades.length;
      await redis.lpush('pulse:macro:trade_density_history', N_T);
      await redis.ltrim('pulse:macro:trade_density_history', 0, 99);
      const densityHistoryRaw = await redis.lrange('pulse:macro:trade_density_history', 0, 99);
      const densityHistory = densityHistoryRaw.map(v => parseInt(v, 10)).filter(v => !isNaN(v));

      let rollingBaseline = 80;
      if (densityHistory.length >= 10) {
        const sorted = [...densityHistory].sort((a, b) => a - b);
        const idx = Math.floor(sorted.length * 0.95);
        rollingBaseline = Math.max(10, sorted[idx]);
      }

      const dualBaseline = 0.6 * 80 + 0.4 * rollingBaseline;
      const tradeDensityNormalized = Math.min(1.0, Math.log1p(N_T) / Math.log1p(dualBaseline));

      let walletEntropy = 0;
      if (N_T > 0 && totalUniqueWallets > 0) {
        let h = 0;
        const walletCounts = new Map<string, number>();
        for (const t of recentTrades) {
          walletCounts.set(t.wallet, (walletCounts.get(t.wallet) || 0) + 1);
        }
        for (const count of walletCounts.values()) {
          const p = count / N_T;
          h -= p * Math.log2(p);
        }
        const maxEntropy = Math.log2(Math.max(2, totalUniqueWallets));
        walletEntropy = maxEntropy > 0 ? h / maxEntropy : 0;
      }

      let providerCoverage = 1.0;
      try {
        const rawHealth = await redis.get('pulse:health:providers');
        if (rawHealth) {
          const parsedHealth = JSON.parse(rawHealth);
          let workingProviders = 0;
          let totalCount = 0;
          for (const key of Object.keys(parsedHealth)) {
            totalCount++;
            if (parsedHealth[key].isUp) {
              workingProviders++;
            }
          }
          if (totalCount > 0) {
            providerCoverage = workingProviders / totalCount;
          }
        }
      } catch {}

      const InfoScore_observed = 0.35 * tradeDensityNormalized + 0.45 * walletEntropy + 0.20 * providerCoverage;

      let previousInferred = 1.0;
      const prevParamsRaw = await redis.get('pulse:macro:regime');
      if (prevParamsRaw) {
        try {
          const prevParams = JSON.parse(prevParamsRaw);
          if (prevParams && prevParams.infoScoreInferred !== undefined) {
            previousInferred = prevParams.infoScoreInferred;
          }
        } catch {}
      }

      const volatility = Math.abs(InfoScore_observed - previousInferred);
      const alpha_smooth = Math.max(0.15, Math.min(0.85, 0.3 + 0.5 * volatility));
      let InfoScore_inferred = alpha_smooth * InfoScore_observed + (1 - alpha_smooth) * previousInferred;

      await redis.lpush('pulse:macro:inferred_history', InfoScore_inferred);
      await redis.ltrim('pulse:macro:inferred_history', 0, 9);
      const inferredHistoryRaw = await redis.lrange('pulse:macro:inferred_history', 0, 9);
      const inferredHistory = inferredHistoryRaw.map(v => parseFloat(v)).filter(v => !isNaN(v));

      if (inferredHistory.length === 10) {
        const mean = inferredHistory.reduce((a, b) => a + b, 0) / 10;
        const variance = inferredHistory.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / 10;
        if (variance < 0.0001) {
          logger.info(`[REGIME_MANAGER] Anti-Persistence reset triggered. Re-anchoring inferred score to observed: ${InfoScore_observed.toFixed(4)}`);
          InfoScore_inferred = InfoScore_observed;
        }
      }

      const lowInfoOverlay = InfoScore_inferred < 0.60;

      logger.info(
        `[REGIME_MANAGER] Proposed classification: ${proposedRegime} | ` +
        `meanM: ${meanM.toFixed(3)} | skewM: ${skewM.toFixed(3)} | kurtM: ${kurtM.toFixed(3)} | ` +
        `volumeTrend: ${volumeTrend.toFixed(2)} SOL | pctSpikes: ${(pctSpikes * 100).toFixed(0)}% | ` +
        `walletOverlap: ${(walletOverlapRatio * 100).toFixed(0)}% | newWalletRatio: ${newWalletRatio.toFixed(2)} | ` +
        `crossTokenCorr: ${crossTokenCorrelation.toFixed(3)} | lateFpr: ${lateFpr.toFixed(1)}% | ` +
        `InfoScore_obs: ${InfoScore_observed.toFixed(3)} | InfoScore_inf: ${InfoScore_inferred.toFixed(3)} | lowInfoOverlay: ${lowInfoOverlay}`
      );

      // 9. Hysteresis (consensus of 3 consecutive identical cycles)
      await redis.lpush('pulse:macro:regime_history', proposedRegime);
      await redis.ltrim('pulse:macro:regime_history', 0, 2);
      const history = await redis.lrange('pulse:macro:regime_history', 0, 2);

      let activeRegime: MarketRegime = proposedRegime;
      const currentActiveRaw = await redis.get('pulse:macro:regime');
      if (currentActiveRaw) {
        try {
          activeRegime = (JSON.parse(currentActiveRaw) as RegimeParameters).regime;
        } catch {}
      }

      if (history.length === 3 && history.every(v => v === history[0])) {
        activeRegime = history[0] as MarketRegime;
      }

      logger.info(`[REGIME_MANAGER] Active regime: ${activeRegime} (history: [${history.join(', ')}])`);
      await this.setRegimeDirect(activeRegime, lowInfoOverlay, InfoScore_inferred);

      try {
        const macroMetrics = {
          crossTokenCorrelation,
          lateFpr,
          walletOverlap: walletOverlapRatio,
          marketMomentum: meanM,
          volumeTrend,
          timestamp: Date.now()
        };
        await redis.set('pulse:macro:metrics', JSON.stringify(macroMetrics));
      } catch (metricsErr: any) {
        logger.warn(`[REGIME_MANAGER] Failed to save macro metrics to Redis: ${metricsErr.message}`);
      }

      return activeRegime;
    } catch (err: any) {
      logger.error('[REGIME_MANAGER] Fatal error during regime update:', err.message);
      return 'CHOP';
    }
  }

  /**
   * Helper to write regime directly to Redis (e.g. on start or during fallback).
   */
  private static async setRegimeDirect(regime: MarketRegime, lowInfoOverlay = false, infoScoreInferred = 1.0) {
    try {
      const redis = QueueManager.getRedisConnection();
      const params = {
        ...paramsMap[regime],
        lowInfoOverlay,
        infoScoreInferred
      };
      await redis.set('pulse:macro:regime', JSON.stringify(params));
      this.cachedParams = params;
      this.cacheTimestamp = Date.now();
    } catch (err: any) {
      logger.error('[REGIME_MANAGER] Failed to set active regime in Redis:', err.message);
    }
  }

  private static pearsonCorrelation(x: number[], y: number[]): number {
    const n = x.length;
    let sumX = 0, sumY = 0, sumXY = 0;
    let sumX2 = 0, sumY2 = 0;
    for (let i = 0; i < n; i++) {
      sumX += x[i];
      sumY += y[i];
      sumXY += x[i] * y[i];
      sumX2 += x[i] * x[i];
      sumY2 += y[i] * y[i];
    }
    const num = n * sumXY - sumX * sumY;
    const den = Math.sqrt((n * sumX2 - sumX * sumX) * (n * sumY2 - sumY * sumY));
    if (den === 0) return 0;
    return num / den;
  }
}
