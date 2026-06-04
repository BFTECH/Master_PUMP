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

  public static incrementRpcAvoidedSigCheck() {
    return this.incrementKey('pulse:metrics:rpc_avoided_sig_check');
  }

  public static incrementRpcAvoidedDedup() {
    return this.incrementKey('pulse:metrics:rpc_avoided_dedup');
  }

  public static incrementTokensDeadEarly() {
    return this.incrementKey('pulse:metrics:tokens_dead_early');
  }

  public static incrementProgressionsEarlyTotal() {
    return this.incrementKey('pulse:metrics:progressions_early_total');
  }

  public static incrementProgressionsLateTotal() {
    return this.incrementKey('pulse:metrics:progressions_late_total');
  }

  public static incrementFalseProgressionsEarly() {
    return this.incrementKey('pulse:metrics:false_progressions_early');
  }

  public static incrementFalseProgressionsLate() {
    return this.incrementKey('pulse:metrics:false_progressions_late');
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

    // New RPC metrics
    const rpcAvoidedDedup = await redis.get('pulse:metrics:rpc_avoided_dedup').catch(() => '0');
    const rpcAvoidedSigCheck = await redis.get('pulse:metrics:rpc_avoided_sig_check').catch(() => '0');
    const tokensDeadEarly = await redis.get('pulse:metrics:tokens_dead_early').catch(() => '0');

    // Split FPR metrics
    const progressionsEarlyTotal = await redis.get('pulse:metrics:progressions_early_total').catch(() => '0');
    const progressionsLateTotal = await redis.get('pulse:metrics:progressions_late_total').catch(() => '0');
    const falseProgressionsEarly = await redis.get('pulse:metrics:false_progressions_early').catch(() => '0');
    const falseProgressionsLate = await redis.get('pulse:metrics:false_progressions_late').catch(() => '0');

    const pEarly = parseInt(progressionsEarlyTotal || '0', 10);
    const pLate = parseInt(progressionsLateTotal || '0', 10);
    const fEarly = parseInt(falseProgressionsEarly || '0', 10);
    const fLate = parseInt(falseProgressionsLate || '0', 10);

    const earlyFpr = pEarly > 0 ? (fEarly / pEarly) * 100 : 0;
    const lateFpr = pLate > 0 ? (fLate / pLate) * 100 : 0;

    // Fetch active regime and calculate rFPR
    const regimeRaw = await redis.get('pulse:macro:regime').catch(() => null);
    let regimeName = 'CHOP';
    let regimePenalty = 1.0;
    if (regimeRaw) {
      try {
        const parsed = JSON.parse(regimeRaw);
        regimeName = parsed.regime || 'CHOP';
        if (regimeName === 'BULL') regimePenalty = 1.25;
        else if (regimeName === 'MANIPULATION') regimePenalty = 0.75;
      } catch {}
    }

    const earlyRFpr = earlyFpr * regimePenalty;
    const lateRFpr = lateFpr * regimePenalty;

    const Token = require('../models/Token').default;
    const [candidatesCount, promisingCount, highConvictionCandidatesCount] = await Promise.all([
      Token.countDocuments({ status: 'candidate' }),
      Token.countDocuments({ status: 'promising' }),
      Token.countDocuments({ status: 'high_conviction_candidate' })
    ]).catch(() => [0, 0, 0]);

    const requestCountsRaw = await redis.get('pulse:health:request_counts').catch(() => null);
    let totalRpcRequests = 0;
    if (requestCountsRaw) {
      try {
        const counts = JSON.parse(requestCountsRaw);
        totalRpcRequests = Object.values(counts).reduce((a: any, b: any) => a + b, 0) as number;
      } catch {}
    }
    const sigGen = parseInt(signalsGenerated || '0', 10);
    const rpcPerSignal = sigGen > 0 ? (totalRpcRequests / sigGen).toFixed(2) : '0';

    logger.info('--- SYSTEM METRICS DUMP ---', {
      eventsProcessedPerMin: this.eventsProcessed,
      tokensAnalyzed: parseInt(tokensAnalyzed || '0', 10),
      tokensDiscarded: parseInt(tokensDiscarded || '0', 10),
      avgPipelineLatencyMs: avgLatency.toFixed(2),
      totalRpcRequests,
      rpcPerSignal,
      rpcAvoidedDedup: parseInt(rpcAvoidedDedup || '0', 10),
      rpcAvoidedSigCheck: parseInt(rpcAvoidedSigCheck || '0', 10),
      tokensDeadEarly: parseInt(tokensDeadEarly || '0', 10),
      regime: regimeName,
      earlyFpr: earlyFpr.toFixed(1) + '%',
      lateFpr: lateFpr.toFixed(1) + '%',
      earlyRFpr: earlyRFpr.toFixed(1) + '%',
      lateRFpr: lateRFpr.toFixed(1) + '%',
      progressionsEarlyTotal: pEarly,
      progressionsLateTotal: pLate,
      falseProgressionsEarly: fEarly,
      falseProgressionsLate: fLate,
      errorsByModule,
      funnel: {
        alphaEvaluated: parseInt(alphaEvaluated || '0', 10),
        alphaAboveThreshold: parseInt(alphaAboveThreshold || '0', 10),
        rugBlocked: parseInt(rugBlocked || '0', 10),
        gatingBlocked: parseInt(gatingBlocked || '0', 10),
        hardKillBlocked: parseInt(hardKillBlocked || '0', 10),
        signalsGenerated: sigGen,
        signalsSent: parseInt(signalsSent || '0', 10),
        signalsCooldown: parseInt(signalsCooldown || '0', 10),
        signalsNoChannel: parseInt(signalsNoChannel || '0', 10),
        candidatesCount,
        promisingCount,
        highConvictionCandidatesCount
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

    // New RPC metrics
    const rpcAvoidedDedup = await redis.get('pulse:metrics:rpc_avoided_dedup').catch(() => '0');
    const rpcAvoidedSigCheck = await redis.get('pulse:metrics:rpc_avoided_sig_check').catch(() => '0');
    const tokensDeadEarly = await redis.get('pulse:metrics:tokens_dead_early').catch(() => '0');

    // Split FPR metrics
    const progressionsEarlyTotal = await redis.get('pulse:metrics:progressions_early_total').catch(() => '0');
    const progressionsLateTotal = await redis.get('pulse:metrics:progressions_late_total').catch(() => '0');
    const falseProgressionsEarly = await redis.get('pulse:metrics:false_progressions_early').catch(() => '0');
    const falseProgressionsLate = await redis.get('pulse:metrics:false_progressions_late').catch(() => '0');

    const pEarly = parseInt(progressionsEarlyTotal || '0', 10);
    const pLate = parseInt(progressionsLateTotal || '0', 10);
    const fEarly = parseInt(falseProgressionsEarly || '0', 10);
    const fLate = parseInt(falseProgressionsLate || '0', 10);

    const earlyFpr = pEarly > 0 ? (fEarly / pEarly) * 100 : 0;
    const lateFpr = pLate > 0 ? (fLate / pLate) * 100 : 0;

    // Fetch active regime and calculate rFPR
    const regimeRaw = await redis.get('pulse:macro:regime').catch(() => null);
    let regimeName = 'CHOP';
    let regimePenalty = 1.0;
    if (regimeRaw) {
      try {
        const parsed = JSON.parse(regimeRaw);
        regimeName = parsed.regime || 'CHOP';
        if (regimeName === 'BULL') regimePenalty = 1.25;
        else if (regimeName === 'MANIPULATION') regimePenalty = 0.75;
      } catch {}
    }

    const earlyRFpr = earlyFpr * regimePenalty;
    const lateRFpr = lateFpr * regimePenalty;

    const Token = require('../models/Token').default;
    const [candidatesCount, promisingCount, highConvictionCandidatesCount] = await Promise.all([
      Token.countDocuments({ status: 'candidate' }),
      Token.countDocuments({ status: 'promising' }),
      Token.countDocuments({ status: 'high_conviction_candidate' })
    ]).catch(() => [0, 0, 0]);

    const requestCountsRaw = await redis.get('pulse:health:request_counts').catch(() => null);
    let totalRpcRequests = 0;
    if (requestCountsRaw) {
      try {
        const counts = JSON.parse(requestCountsRaw);
        totalRpcRequests = Object.values(counts).reduce((a: any, b: any) => a + b, 0) as number;
      } catch {}
    }
    const sigGen = parseInt(signalsGenerated || '0', 10);
    const rpcPerSignal = sigGen > 0 ? totalRpcRequests / sigGen : 0;
    const rpcPerHighConviction = highConvictionCandidatesCount > 0 ? totalRpcRequests / highConvictionCandidatesCount : 0;

    // Convert object values to numbers
    const formattedErrors: Record<string, number> = {};
    for (const [key, val] of Object.entries(errorsByModule)) {
      formattedErrors[key] = parseInt(val as string, 10);
    }
 
    return {
      tokensAnalyzed: parseInt(tokensAnalyzed || '0', 10),
      tokensDiscarded: parseInt(tokensDiscarded || '0', 10),
      avgPipelineLatencyMs: avgLatency,
      totalRpcRequests,
      rpcPerSignal,
      rpcPerHighConviction,
      rpcAvoidedDedup: parseInt(rpcAvoidedDedup || '0', 10),
      rpcAvoidedSigCheck: parseInt(rpcAvoidedSigCheck || '0', 10),
      tokensDeadEarly: parseInt(tokensDeadEarly || '0', 10),
      errorsByModule: formattedErrors,
      progressionsEarlyTotal: pEarly,
      progressionsLateTotal: pLate,
      falseProgressionsEarly: fEarly,
      falseProgressionsLate: fLate,
      earlyFpr,
      lateFpr,
      regime: regimeName,
      earlyRFpr,
      lateRFpr,
      funnel: {
        alphaEvaluated: parseInt(alphaEvaluated || '0', 10),
        alphaAboveThreshold: parseInt(alphaAboveThreshold || '0', 10),
        rugBlocked: parseInt(rugBlocked || '0', 10),
        gatingBlocked: parseInt(gatingBlocked || '0', 10),
        hardKillBlocked: parseInt(hardKillBlocked || '0', 10),
        signalsGenerated: sigGen,
        signalsSent: parseInt(signalsSent || '0', 10),
        signalsCooldown: parseInt(signalsCooldown || '0', 10),
        signalsNoChannel: parseInt(signalsNoChannel || '0', 10),
        candidatesCount,
        promisingCount,
        highConvictionCandidatesCount
      }
    };
  }

  public static async getAlphaDistributionSnapshot(hours = 24, threshold = 71) {
    try {
      const Token = require('../models/Token').default;
      const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
      
      const startAgg = Date.now();
      const results = await Token.aggregate([
        { $match: { firstSeenAt: { $gte: cutoff } } },
        {
          $group: {
            _id: null,
            totalEvaluated: { $sum: 1 },
            countGte40: { $sum: { $cond: [ { $gte: ["$alphaScore", 40] }, 1, 0 ] } },
            countGte48: { $sum: { $cond: [ { $gte: ["$alphaScore", 48] }, 1, 0 ] } },
            countGte55: { $sum: { $cond: [ { $gte: ["$alphaScore", 55] }, 1, 0 ] } },
            countGteThreshold: { $sum: { $cond: [ { $gte: ["$alphaScore", threshold] }, 1, 0 ] } },
            significantScores: {
              $push: {
                $cond: [ { $gte: ["$alphaScore", 10] }, "$alphaScore", "$$REMOVE" ]
              }
            }
          }
        }
      ]);
      const aggDuration = Date.now() - startAgg;

      if (!results || results.length === 0) {
        logger.info(`[ALPHA_DISTRIBUTION] documentsMatched=0 | aggregationMs=${aggDuration} | scoresReturned=0`);
        return {
          totalEvaluated: 0,
          significantCount: 0,
          avg: 0,
          median: 0,
          p90: 0,
          p95: 0,
          max: 0,
          countGte40: 0,
          countGte48: 0,
          countGte55: 0,
          countGteThreshold: 0
        };
      }

      const { totalEvaluated, countGte40, countGte48, countGte55, countGteThreshold, significantScores } = results[0];
      
      logger.info(`[ALPHA_DISTRIBUTION] documentsMatched=${totalEvaluated} | aggregationMs=${aggDuration} | scoresReturned=${significantScores ? significantScores.length : 0}`);

      if (!significantScores || significantScores.length === 0) {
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

      // Sort in memory to compute median and percentiles
      const sorted = [...significantScores].sort((a: number, b: number) => a - b);
      const count = sorted.length;
      const sum = sorted.reduce((a: number, b: number) => a + b, 0);
      const avg = Math.round(sum / count);
      
      const median = sorted[Math.floor(count * 0.5)];
      const p90 = sorted[Math.floor(count * 0.9)] ?? sorted[count - 1];
      const p95 = sorted[Math.floor(count * 0.95)] ?? sorted[count - 1];
      const max = sorted[count - 1];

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
