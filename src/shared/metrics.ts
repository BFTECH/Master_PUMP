import { logger } from './logger';
import { QueueManager } from '../queue/QueueManager';

export class MetricsCollector {
  private static eventsProcessed = 0;
  private static pipelineLatencies: number[] = [];
  private static intervalId: NodeJS.Timeout | null = null;

  public static incrementEvents() {
    this.eventsProcessed++;
  }

  public static async incrementTokensAnalyzed() {
    try {
      const redis = QueueManager.getRedisConnection();
      await redis.incr('pulse:metrics:tokens_analyzed');
    } catch (e: any) {
      logger.error('[METRICS] Redis error in incrementTokensAnalyzed:', e.message);
    }
  }


  public static async incrementTokensDiscarded() {
    try {
      const redis = QueueManager.getRedisConnection();
      await redis.incr('pulse:metrics:tokens_discarded');
    } catch (e: any) {
      logger.error('[METRICS] Redis error in incrementTokensDiscarded:', e.message);
    }
  }

  private static async incrementKey(key: string) {
    try {
      const redis = QueueManager.getRedisConnection();
      await redis.incr(key);
    } catch (e: any) {
      logger.error(`[METRICS] Redis error in incrementKey(${key}):`, e.message);
    }
  }

  public static incrementAlphaEvaluated() {
    return this.incrementKey('pulse:metrics:alpha_evaluated');
  }

  public static incrementAlphaAboveThreshold() {
    return this.incrementKey('pulse:metrics:alpha_above_threshold');
  }

  public static incrementRugBlocked() {
    return this.incrementKey('pulse:metrics:rug_blocked');
  }

  public static incrementGatingBlocked() {
    return this.incrementKey('pulse:metrics:gating_blocked');
  }

  public static incrementHardKillBlocked() {
    return this.incrementKey('pulse:metrics:hard_kill_blocked');
  }

  public static incrementSignalsGenerated() {
    return this.incrementKey('pulse:metrics:signals_generated');
  }

  public static incrementSignalsSent() {
    return this.incrementKey('pulse:metrics:signals_sent');
  }

  public static incrementSignalsCooldown() {
    return this.incrementKey('pulse:metrics:signals_cooldown');
  }

  public static incrementSignalsNoChannel() {
    return this.incrementKey('pulse:metrics:signals_no_channel');
  }

  public static recordLatency(ms: number) {
    try {
      const redis = QueueManager.getRedisConnection();
      redis.lpush('pulse:metrics:latencies', ms.toString()).catch(e => logger.error('[METRICS] Redis error in lpush:', e.message));
      redis.ltrim('pulse:metrics:latencies', 0, 99).catch(e => logger.error('[METRICS] Redis error in ltrim:', e.message));
    } catch (e: any) {
      logger.error('[METRICS] Redis error in recordLatency:', e.message);
    }
  }

  public static incrementError(moduleName: string) {
    QueueManager.getRedisConnection().hincrby('pulse:metrics:errors', moduleName, 1).catch(e => logger.error('[METRICS] Redis error:', e.message));
  }

  public static startReporting(intervalMs = 60000) {
    if (this.intervalId) return;

    this.intervalId = setInterval(async () => {
      await this.report();
    }, intervalMs);
  }

  public static stopReporting() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private static async report() {
    const redis = QueueManager.getRedisConnection();
    const latenciesRaw = await redis.lrange('pulse:metrics:latencies', 0, 99).catch(() => []);
    const latencies = latenciesRaw.map(v => parseFloat(v)).filter(v => !isNaN(v));
    const avgLatency = latencies.length > 0
      ? latencies.reduce((a, b) => a + b, 0) / latencies.length
      : 0;

    const tokensAnalyzed = await redis.get('pulse:metrics:tokens_analyzed').catch(() => '0');
    const tokensDiscarded = await redis.get('pulse:metrics:tokens_discarded').catch(() => '0');
    const errorsByModule = await redis.hgetall('pulse:metrics:errors').catch(() => ({}));

    // Funnel stats
    const alphaEvaluated = await redis.get('pulse:metrics:alpha_evaluated').catch(() => '0');
    const alphaAboveThreshold = await redis.get('pulse:metrics:alpha_above_threshold').catch(() => '0');
    const rugBlocked = await redis.get('pulse:metrics:rug_blocked').catch(() => '0');
    const gatingBlocked = await redis.get('pulse:metrics:gating_blocked').catch(() => '0');
    const hardKillBlocked = await redis.get('pulse:metrics:hard_kill_blocked').catch(() => '0');
    const signalsGenerated = await redis.get('pulse:metrics:signals_generated').catch(() => '0');
    const signalsSent = await redis.get('pulse:metrics:signals_sent').catch(() => '0');
    const signalsCooldown = await redis.get('pulse:metrics:signals_cooldown').catch(() => '0');
    const signalsNoChannel = await redis.get('pulse:metrics:signals_no_channel').catch(() => '0');

    logger.info('--- SYSTEM METRICS DUMP ---', {
      eventsProcessedPerMin: this.eventsProcessed,
      tokensAnalyzed: parseInt(tokensAnalyzed || '0', 10),
      tokensDiscarded: parseInt(tokensDiscarded || '0', 10),
      avgPipelineLatencyMs: avgLatency.toFixed(2),
      errorsByModule,
      funnel: {
        alphaEvaluated: parseInt(alphaEvaluated || '0', 10),
        alphaAboveThreshold: parseInt(alphaAboveThreshold || '0', 10),
        rugBlocked: parseInt(rugBlocked || '0', 10),
        gatingBlocked: parseInt(gatingBlocked || '0', 10),
        hardKillBlocked: parseInt(hardKillBlocked || '0', 10),
        signalsGenerated: parseInt(signalsGenerated || '0', 10),
        signalsSent: parseInt(signalsSent || '0', 10),
        signalsCooldown: parseInt(signalsCooldown || '0', 10),
        signalsNoChannel: parseInt(signalsNoChannel || '0', 10),
      }
    });

    this.eventsProcessed = 0;
  }

  public static async getSnapshot() {
    const redis = QueueManager.getRedisConnection();
    const latenciesRaw = await redis.lrange('pulse:metrics:latencies', 0, 99).catch(() => []);
    const latencies = latenciesRaw.map(v => parseFloat(v)).filter(v => !isNaN(v));
    const avgLatency = latencies.length > 0
      ? latencies.reduce((a, b) => a + b, 0) / latencies.length
      : 0;

    const tokensAnalyzed = await redis.get('pulse:metrics:tokens_analyzed').catch(() => '0');
    const tokensDiscarded = await redis.get('pulse:metrics:tokens_discarded').catch(() => '0');
    const errorsByModule = await redis.hgetall('pulse:metrics:errors').catch(() => ({}));

    // Funnel stats
    const alphaEvaluated = await redis.get('pulse:metrics:alpha_evaluated').catch(() => '0');
    const alphaAboveThreshold = await redis.get('pulse:metrics:alpha_above_threshold').catch(() => '0');
    const rugBlocked = await redis.get('pulse:metrics:rug_blocked').catch(() => '0');
    const gatingBlocked = await redis.get('pulse:metrics:gating_blocked').catch(() => '0');
    const hardKillBlocked = await redis.get('pulse:metrics:hard_kill_blocked').catch(() => '0');
    const signalsGenerated = await redis.get('pulse:metrics:signals_generated').catch(() => '0');
    const signalsSent = await redis.get('pulse:metrics:signals_sent').catch(() => '0');
    const signalsCooldown = await redis.get('pulse:metrics:signals_cooldown').catch(() => '0');
    const signalsNoChannel = await redis.get('pulse:metrics:signals_no_channel').catch(() => '0');

    // Convert object values to numbers
    const formattedErrors: Record<string, number> = {};
    for (const [key, val] of Object.entries(errorsByModule)) {
      formattedErrors[key] = parseInt(val as string, 10);
    }

    return {
      tokensAnalyzed: parseInt(tokensAnalyzed || '0', 10),
      tokensDiscarded: parseInt(tokensDiscarded || '0', 10),
      avgPipelineLatencyMs: avgLatency,
      errorsByModule: formattedErrors,
      funnel: {
        alphaEvaluated: parseInt(alphaEvaluated || '0', 10),
        alphaAboveThreshold: parseInt(alphaAboveThreshold || '0', 10),
        rugBlocked: parseInt(rugBlocked || '0', 10),
        gatingBlocked: parseInt(gatingBlocked || '0', 10),
        hardKillBlocked: parseInt(hardKillBlocked || '0', 10),
        signalsGenerated: parseInt(signalsGenerated || '0', 10),
        signalsSent: parseInt(signalsSent || '0', 10),
        signalsCooldown: parseInt(signalsCooldown || '0', 10),
        signalsNoChannel: parseInt(signalsNoChannel || '0', 10),
      }
    };
  }

  public static async getAlphaDistributionSnapshot(hours = 24, threshold = 71) {
    try {
      const Token = require('../models/Token').default;
      const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
      
      const tokens = await Token.find({
        lastUpdatedAt: { $gte: cutoff }
      }, { alphaScore: 1 }).lean();

      const totalEvaluated = tokens.length;

      // Filter significant scores (Alpha >= 10) for mathematical distribution stats
      const significantScores = tokens
        .map((t: any) => (t.alphaScore || 0) as number)
        .filter((score: number) => score >= 10)
        .sort((a: number, b: number) => a - b);

      let countGte40 = 0;
      let countGte48 = 0;
      let countGte55 = 0;
      let countGteThreshold = 0;

      for (const t of tokens) {
        const score = t.alphaScore || 0;
        if (score >= 40) countGte40++;
        if (score >= 48) countGte48++;
        if (score >= 55) countGte55++;
        if (score >= threshold) countGteThreshold++;
      }

      if (significantScores.length === 0) {
        return {
          totalEvaluated,
          significantCount: 0,
          avg: 0,
          median: 0,
          p90: 0,
          p95: 0,
          max: 0,
          countGte40,
          countGte48,
          countGte55,
          countGteThreshold
        };
      }

      const count = significantScores.length;
      const sum = significantScores.reduce((a: number, b: number) => a + b, 0);
      const avg = Math.round(sum / count);
      
      const median = significantScores[Math.floor(count * 0.5)];
      const p90 = significantScores[Math.floor(count * 0.9)] ?? significantScores[count - 1];
      const p95 = significantScores[Math.floor(count * 0.95)] ?? significantScores[count - 1];
      const max = significantScores[count - 1];

      return {
        totalEvaluated,
        significantCount: count,
        avg,
        median,
        p90,
        p95,
        max,
        countGte40,
        countGte48,
        countGte55,
        countGteThreshold
      };
    } catch (e: any) {
      logger.error('[METRICS] Error getting alpha distribution snapshot:', e.message);
      return null;
    }
  }
}
