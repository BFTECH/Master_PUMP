import Token from '../../models/Token';
import Trade from '../../models/Trade';
import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

export type MarketRegime = 'BULL' | 'CHOP' | 'MANIPULATION';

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
}

const paramsMap: Record<MarketRegime, RegimeParameters> = {
  BULL: {
    regime: 'BULL',
    regimeMultiplier: 1.05,
    alpha: 2.5,
    beta: 1.5,
    gamma: 3.5,
    lambda_R: 0.3,
    thresholdPromising: 0.50,
    thresholdHighConviction: 0.70,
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
    thresholdPromising: 0.60,
    thresholdHighConviction: 0.80,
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
    thresholdPromising: 0.70,
    thresholdHighConviction: 0.90,
    deepFetchDisabled: true,
    eventBumpIgnored: true,
  }
};

export class MarketRegimeManager {
  private static cachedParams: RegimeParameters | null = null;
  private static cacheTimestamp = 0;
  private static readonly CACHE_TTL_MS = 10000; // 10 seconds local cache for score engine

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
    return paramsMap.CHOP;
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
        await this.setRegimeDirect('CHOP');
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

      // 6. Fetch late FPR metric from Redis
      const progressionsLateTotal = await redis.get('pulse:metrics:progressions_late_total').catch(() => '0');
      const falseProgressionsLate = await redis.get('pulse:metrics:false_progressions_late').catch(() => '0');
      const pLate = parseInt(progressionsLateTotal || '0', 10);
      const fLate = parseInt(falseProgressionsLate || '0', 10);
      const lateFpr = pLate > 0 ? (fLate / pLate) * 100 : 0;

      // 7. Regime classification logic
      let proposedRegime: MarketRegime = 'CHOP';
      if (walletOverlapRatio > 0.3 || newWalletRatio > 0.8 || pctSpikes > 0.4) {
        proposedRegime = 'MANIPULATION';
      } else if (meanM > 0.4 && volumeTrend > 0 && walletOverlapRatio < 0.15 && lateFpr < 25) {
        proposedRegime = 'BULL';
      }

      logger.info(
        `[REGIME_MANAGER] Proposed classification: ${proposedRegime} | ` +
        `meanM: ${meanM.toFixed(3)} | skewM: ${skewM.toFixed(3)} | kurtM: ${kurtM.toFixed(3)} | ` +
        `volumeTrend: ${volumeTrend.toFixed(2)} SOL | pctSpikes: ${(pctSpikes * 100).toFixed(0)}% | ` +
        `walletOverlap: ${(walletOverlapRatio * 100).toFixed(0)}% | newWalletRatio: ${newWalletRatio.toFixed(2)} | ` +
        `lateFpr: ${lateFpr.toFixed(1)}%`
      );

      // 8. Hysteresis (consensus of 3 consecutive identical cycles)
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
      await this.setRegimeDirect(activeRegime);
      return activeRegime;
    } catch (err: any) {
      logger.error('[REGIME_MANAGER] Fatal error during regime update:', err.message);
      return 'CHOP';
    }
  }

  /**
   * Helper to write regime directly to Redis (e.g. on start or during fallback).
   */
  private static async setRegimeDirect(regime: MarketRegime) {
    try {
      const redis = QueueManager.getRedisConnection();
      const params = paramsMap[regime];
      await redis.set('pulse:macro:regime', JSON.stringify(params));
      this.cachedParams = params;
      this.cacheTimestamp = Date.now();
    } catch (err: any) {
      logger.error('[REGIME_MANAGER] Failed to set active regime in Redis:', err.message);
    }
  }
}
