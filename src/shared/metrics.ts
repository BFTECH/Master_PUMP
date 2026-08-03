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
      await redis.incr('pulse:metrics:tokens_analyzed_daily');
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

  public static incrementRejection(stage: string, field: string) {
    return this.incrementKey(`pulse:metrics:rejections:${stage}:${field}`);
  }

  public static incrementNearMiss(stage: string, field: string) {
    return this.incrementKey(`pulse:metrics:rejections:near_miss:${stage}:${field}`);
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

  private static async computeRealizedMetrics() {
    try {
      const Alert = require('../models/Alert').default;
      const Token = require('../models/Token').default;
      
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const recentAlerts = await Alert.find({
        createdAt: { $gte: twentyFourHoursAgo }
      }).lean();

      // Map each tokenMint to its highest alert type
      const alertMap = new Map<string, string>();
      for (const a of recentAlerts) {
        const current = alertMap.get(a.tokenMint);
        if (a.alertType === 'high_conviction') {
          alertMap.set(a.tokenMint, 'high_conviction');
        } else if (a.alertType === 'early_alpha' && current !== 'high_conviction') {
          alertMap.set(a.tokenMint, 'early_alpha');
        }
      }

      const filteredAlerts = recentAlerts.filter((a: any) =>
        a.alertType === 'early_alpha' || a.alertType === 'high_conviction'
      );
      
      const mints = filteredAlerts.map((a: any) => a.tokenMint);
      const tokens = await Token.find({ mint: { $in: mints } }, { mint: 1, status: 1 }).lean();
      const tokenStatusMap = new Map(tokens.map((t: any) => [t.mint, t.status]));
      
      let earlyFailureWeightSum = 0;
      let earlyMaxWeightSum = 0;
      let lateFailureWeightSum = 0;
      let lateMaxWeightSum = 0;
      
      let earlyFailures = 0;
      let lateFailures = 0;
      let earlyTotal = 0;
      let lateTotal = 0;
      
      let totalEmcr = 0;
      let countEmcr = 0;
      
      for (const alert of filteredAlerts) {
        const status = tokenStatusMap.get(alert.tokenMint);
        const r1h = alert.roiSnapshots?.roi1h;
        const r6h = alert.roiSnapshots?.roi6h;
        const r24h = alert.roiSnapshots?.roi24h;
        
        let latestRoi = 0;
        if (r24h !== undefined) latestRoi = r24h;
        else if (r6h !== undefined) latestRoi = r6h;
        else if (r1h !== undefined) latestRoi = r1h;
        
        const hasFailed = (status === 'dead' || status === 'dead_early' || status === 'rugged' || latestRoi < 0);
        
        if (alert.alertType === 'early_alpha') {
          earlyTotal++;
          earlyMaxWeightSum += 1.5;
          if (hasFailed) {
            earlyFailures++;
            if (r1h !== undefined && r1h < 0) earlyFailureWeightSum += 1.5;
            else if (r6h !== undefined && r6h < 0) earlyFailureWeightSum += 1.0;
            else if (r24h !== undefined && r24h < 0) earlyFailureWeightSum += 0.5;
            else earlyFailureWeightSum += 1.5;
          }
        } else if (alert.alertType === 'high_conviction') {
          lateTotal++;
          lateMaxWeightSum += 2.0;
          if (hasFailed) {
            lateFailures++;
            if (r1h !== undefined && r1h < 0) lateFailureWeightSum += 2.0;
            else if (r6h !== undefined && r6h < 0) lateFailureWeightSum += 1.5;
            else if (r24h !== undefined && r24h < 0) lateFailureWeightSum += 1.0;
            else lateFailureWeightSum += 2.0;
          }
        }
        
        if (alert.expectedMoveCaptureRatio !== undefined) {
          totalEmcr += alert.expectedMoveCaptureRatio;
          countEmcr++;
        }
      }
      
      const earlyFpr = earlyMaxWeightSum > 0 ? (earlyFailureWeightSum / earlyMaxWeightSum) * 100 : 0;
      const lateFpr = lateMaxWeightSum > 0 ? (lateFailureWeightSum / lateMaxWeightSum) * 100 : 0;
      const emcr = countEmcr > 0 ? (totalEmcr / countEmcr) * 100 : 0.0;

      // High Conviction Survival Rate
      const hcAlerts = filteredAlerts.filter((a: any) => a.alertType === 'high_conviction');
      const hcSurvivalRate = hcAlerts.length > 0
        ? (hcAlerts.filter((a: any) => {
            const status = tokenStatusMap.get(a.tokenMint);
            const r1h = a.roiSnapshots?.roi1h;
            const r6h = a.roiSnapshots?.roi6h;
            const r24h = a.roiSnapshots?.roi24h;
            let latestRoi = 0;
            if (r24h !== undefined) latestRoi = r24h;
            else if (r6h !== undefined) latestRoi = r6h;
            else if (r1h !== undefined) latestRoi = r1h;
            return !(status === 'dead' || status === 'dead_early' || status === 'rugged' || latestRoi < 0);
          }).length / hcAlerts.length) * 100
        : 100.0;

      // Realized Alert PnL (24h ROI mean)
      const alertsWithActualRoi = filteredAlerts.filter((a: any) => {
        const r1h = a.roiSnapshots?.roi1h;
        const r6h = a.roiSnapshots?.roi6h;
        const r24h = a.roiSnapshots?.roi24h;
        return r24h !== undefined || r6h !== undefined || r1h !== undefined;
      });
      const avgRealizedPnL = alertsWithActualRoi.length > 0
        ? alertsWithActualRoi.reduce((sum: number, a: any) => {
            const r1h = a.roiSnapshots?.roi1h;
            const r6h = a.roiSnapshots?.roi6h;
            const r24h = a.roiSnapshots?.roi24h;
            let latestRoi = 0;
            if (r24h !== undefined) latestRoi = r24h;
            else if (r6h !== undefined) latestRoi = r6h;
            else if (r1h !== undefined) latestRoi = r1h;
            return sum + latestRoi;
          }, 0) / alertsWithActualRoi.length
        : 0.0;

      // Average Efficiency Gain
      const alertsWithEg = recentAlerts.filter((a: any) => a.efficiencyGain !== undefined);
      const avgEg = alertsWithEg.length > 0
        ? alertsWithEg.reduce((sum: number, a: any) => sum + (a.efficiencyGain || 0), 0) / alertsWithEg.length
        : 0.0;

      // Weighted Opportunity Miss Rate (OMR)
      const tokens24h = await Token.find({
        firstSeenAt: { $gte: twentyFourHoursAgo }
      }).lean();

      let totalPumpedTokens = 0;
      let totalMissWeight = 0;

      for (const t of tokens24h) {
        const initialMc = t.metrics && t.metrics.length > 0 ? t.metrics[0].marketcap : t.marketcap;
        if (!initialMc || initialMc <= 0) continue;

        let peakMc = initialMc;
        if (t.metrics && t.metrics.length > 0) {
          for (const m of t.metrics) {
            if (m.marketcap > peakMc) peakMc = m.marketcap;
          }
        }
        if (t.marketcap > peakMc) peakMc = t.marketcap;

        if (peakMc >= 1.5 * initialMc) {
          totalPumpedTokens++;
          const alertType = alertMap.get(t.mint);
          if (alertType === 'high_conviction') {
            // caught: 0% miss weight
          } else if (alertType === 'early_alpha') {
            totalMissWeight += 0.5;
          } else {
            totalMissWeight += 1.0;
          }
        }
      }

      const omr = (totalMissWeight / (totalPumpedTokens + 0.001)) * 100;

      // Execution Trade Metrics
      const ExecutionTrade = require('../models/ExecutionTrade').default;
      const executionTrades = await ExecutionTrade.find({
        createdAt: { $gte: twentyFourHoursAgo }
      }).lean();

      let totalExecPnL = 0;
      let countExecPnL = 0;
      let totalEer = 0;
      let countEer = 0;
      let totalRaEer = 0;
      let countRaEer = 0;

      for (const t of executionTrades) {
        if (t.realizedPnL !== undefined) {
          totalExecPnL += t.realizedPnL;
          countExecPnL++;
        }
        if (t.eer !== undefined) {
          totalEer += t.eer;
          countEer++;
        }
        if (t.raEer !== undefined) {
          totalRaEer += t.raEer;
          countRaEer++;
        }
      }

      const activeTrades = await ExecutionTrade.find({ status: 'active' }).lean();
      const totalExposure = activeTrades.reduce((sum: number, t: any) => sum + (t.allocatedSol || 0.0), 0.0);
      
      return { 
        earlyFpr, 
        lateFpr, 
        emcr, 
        pEarly: earlyTotal, 
        pLate: lateTotal, 
        fEarly: earlyFailures, 
        fLate: lateFailures,
        hcSurvivalRate,
        avgRealizedPnL,
        avgEg,
        omr,
        avgExecPnL: countExecPnL > 0 ? totalExecPnL / countExecPnL : 0.0,
        avgEer: countEer > 0 ? totalEer / countEer : 1.0,
        avgRaEer: countRaEer > 0 ? totalRaEer / countRaEer : 1.0,
        totalExposure
      };
    } catch (err: any) {
      logger.error('[METRICS] Error computing realized metrics:', err.message);
      return { earlyFpr: 0, lateFpr: 0, emcr: 0, pEarly: 0, pLate: 0, fEarly: 0, fLate: 0, hcSurvivalRate: 100, avgRealizedPnL: 0, avgEg: 0, omr: 0, avgExecPnL: 0, avgEer: 1, avgRaEer: 1, totalExposure: 0 };
    }
  }

  private static async report() {
    const redis = QueueManager.getRedisConnection();

    const rejectionKeys = [
      'candidate_to_promising:p_conviction',
      'candidate_to_promising:p_prev',
      'candidate_to_promising:c_prime',
      'promising_to_high_conviction:p_conviction',
      'promising_to_high_conviction:sustainability',
      'promising_to_high_conviction:exit_pressure',
      'promising_to_high_conviction:momentum',
      'promising_to_high_conviction:c_prime',
      'promising_to_high_conviction:momentum_growth',
      'high_conviction_alert:regime_confidence',
      'high_conviction_alert:market_score',
      'high_conviction_alert:sniper_score',
      'early_alpha_alert:regime_confidence',
      'early_alpha_alert:market_score',
      'early_alpha_alert:sniper_score',
      'early_alpha_alert:instant_reversals',
      'early_alpha_alert:wallet_dispersion'
    ];

    const rejectionPromises = rejectionKeys.map(async (k) => {
      const rejVal = await redis.get(`pulse:metrics:rejections:${k}`).catch(() => '0');
      const nmVal = await redis.get(`pulse:metrics:rejections:near_miss:${k}`).catch(() => '0');
      return {
        key: k,
        rejections: parseInt(rejVal || '0', 10),
        nearMisses: parseInt(nmVal || '0', 10)
      };
    });

    const rejectionStats = await Promise.all(rejectionPromises);
    const totalRejections = rejectionStats.reduce((sum, item) => sum + item.rejections, 0);

    const rankingList = rejectionStats
      .filter(item => item.rejections > 0)
      .sort((a, b) => b.rejections - a.rejections)
      .map(item => {
        const pct = totalRejections > 0 ? ((item.rejections / totalRejections) * 100).toFixed(1) + '%' : '0%';
        return `${item.key}: ${item.rejections} (${pct})`;
      });

    const nearMissesList = rejectionStats
      .filter(item => item.nearMisses > 0)
      .map(item => `${item.key}: ${item.nearMisses}`);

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

    // Realized FPR & EMCR calculations
    const {
      earlyFpr,
      lateFpr,
      emcr,
      pEarly,
      pLate,
      fEarly,
      fLate,
      hcSurvivalRate,
      avgRealizedPnL,
      avgEg,
      omr,
      avgExecPnL,
      avgEer,
      avgRaEer,
      totalExposure
    } = await this.computeRealizedMetrics();

    // Fetch active regime and calculate rFPR
    const regimeRaw = await redis.get('pulse:macro:regime').catch(() => null);
    let regimeName = 'CHOP';
    let regimePenalty = 1.0;
    if (regimeRaw) {
      try {
        const parsed = JSON.parse(regimeRaw);
        regimeName = parsed.regime || 'CHOP';
        if (regimeName === 'BULL') regimePenalty = 1.25;
        else if (regimeName === 'MANIPULATION_CHOP') regimePenalty = 0.85;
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

    // DMPEM metrics retrieval
    const carRaw = await redis.get('pulse:dmpem:metrics:car').catch(() => null);
    const deiRaw = await redis.get('pulse:dmpem:metrics:dei').catch(() => null);
    const car = carRaw ? parseFloat(carRaw) * 100 : 100.0;
    const dei = deiRaw ? parseFloat(deiRaw) : 0.0;

    const { RpcPoolManager } = require('../providers/RpcPoolManager');
    const { DmpemRouter } = require('../providers/DmpemRouter');
    const endpoints = RpcPoolManager.getEndpoints();
    const statsList: any[] = [];
    const prs: Record<string, number> = {};
    for (const ep of endpoints) {
      const used = await RpcPoolManager.getCreditsUsed(ep.name);
      statsList.push({
        name: ep.name,
        latencyMs: ep.latencyMs,
        failureRate: ep.failureRate,
        consecutiveFailures: ep.consecutiveFailures,
        budgetLimit: ep.budgetLimit,
        creditsUsed: used,
        state: ep.state || 'HEALTHY',
        lastStateTransition: ep.lastStateTransition || Date.now(),
      });
      prs[ep.name] = Math.round((1.0 - ep.failureRate) * 100);
    }
    const routingEntropy = DmpemRouter.calculateRoutingEntropy(statsList);

    const requestCountsRaw = await redis.hgetall('pulse:health:request_counts_hash').catch(() => null);
    let totalRpcRequests = 0;
    if (requestCountsRaw && Object.keys(requestCountsRaw).length > 0) {
      try {
        totalRpcRequests = Object.values(requestCountsRaw).reduce((a: number, b: any) => a + (parseInt(b, 10) || 0), 0);
      } catch {}
    } else {
      const legacyRaw = await redis.get('pulse:health:request_counts').catch(() => null);
      if (legacyRaw) {
        try {
          const counts = JSON.parse(legacyRaw);
          totalRpcRequests = Object.values(counts).reduce((a: any, b: any) => a + b, 0) as number;
        } catch {}
      }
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
      hcSurvivalRate: hcSurvivalRate.toFixed(1) + '%',
      avgRealizedPnL: avgRealizedPnL.toFixed(1) + '%',
      avgEg: avgEg.toFixed(1) + '%',
      omr: omr.toFixed(1) + '%',
      avgExecPnL: avgExecPnL.toFixed(1) + '%',
      avgEer: avgEer.toFixed(2),
      avgRaEer: avgRaEer.toFixed(2),
      totalExposure: totalExposure.toFixed(2) + ' SOL',
      progressionsEarlyTotal: pEarly,
      progressionsLateTotal: pLate,
      falseProgressionsEarly: fEarly,
      falseProgressionsLate: fLate,
      dmpem: {
        car: car.toFixed(1) + '%',
        dei: dei.toFixed(2),
        routingEntropy: routingEntropy.toFixed(3),
        prs
      },
      errorsByModule,
      rejections: {
        total: totalRejections,
        ranking: rankingList,
        nearMisses: nearMissesList
      },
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

    const rejectionKeys = [
      'candidate_to_promising:p_conviction',
      'candidate_to_promising:p_prev',
      'candidate_to_promising:c_prime',
      'promising_to_high_conviction:p_conviction',
      'promising_to_high_conviction:sustainability',
      'promising_to_high_conviction:exit_pressure',
      'promising_to_high_conviction:momentum',
      'promising_to_high_conviction:c_prime',
      'promising_to_high_conviction:momentum_growth',
      'high_conviction_alert:regime_confidence',
      'high_conviction_alert:market_score',
      'high_conviction_alert:sniper_score',
      'early_alpha_alert:regime_confidence',
      'early_alpha_alert:market_score',
      'early_alpha_alert:sniper_score',
      'early_alpha_alert:instant_reversals',
      'early_alpha_alert:wallet_dispersion'
    ];

    const rejectionPromises = rejectionKeys.map(async (k) => {
      const rejVal = await redis.get(`pulse:metrics:rejections:${k}`).catch(() => '0');
      const nmVal = await redis.get(`pulse:metrics:rejections:near_miss:${k}`).catch(() => '0');
      return {
        key: k,
        rejections: parseInt(rejVal || '0', 10),
        nearMisses: parseInt(nmVal || '0', 10)
      };
    });

    const rejectionStats = await Promise.all(rejectionPromises);
    const totalRejections = rejectionStats.reduce((sum, item) => sum + item.rejections, 0);

    const rankingList = rejectionStats
      .filter(item => item.rejections > 0)
      .sort((a, b) => b.rejections - a.rejections)
      .map(item => {
        const pct = totalRejections > 0 ? ((item.rejections / totalRejections) * 100).toFixed(1) + '%' : '0%';
        return `${item.key}: ${item.rejections} (${pct})`;
      });

    const nearMissesList = rejectionStats
      .filter(item => item.nearMisses > 0)
      .map(item => `${item.key}: ${item.nearMisses}`);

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

    // Realized FPR & EMCR calculations
    const {
      earlyFpr,
      lateFpr,
      emcr,
      pEarly,
      pLate,
      fEarly,
      fLate,
      hcSurvivalRate,
      avgRealizedPnL,
      avgEg,
      omr,
      avgExecPnL,
      avgEer,
      avgRaEer,
      totalExposure
    } = await this.computeRealizedMetrics();

    // Fetch active regime and calculate rFPR
    const regimeRaw = await redis.get('pulse:macro:regime').catch(() => null);
    let regimeName = 'CHOP';
    let regimePenalty = 1.0;
    if (regimeRaw) {
      try {
        const parsed = JSON.parse(regimeRaw);
        regimeName = parsed.regime || 'CHOP';
        if (regimeName === 'BULL') regimePenalty = 1.25;
        else if (regimeName === 'MANIPULATION_CHOP') regimePenalty = 0.85;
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

    // DMPEM metrics retrieval
    const carRaw = await redis.get('pulse:dmpem:metrics:car').catch(() => null);
    const deiRaw = await redis.get('pulse:dmpem:metrics:dei').catch(() => null);
    const car = carRaw ? parseFloat(carRaw) * 100 : 100.0;
    const dei = deiRaw ? parseFloat(deiRaw) : 0.0;

    const { RpcPoolManager } = require('../providers/RpcPoolManager');
    const { DmpemRouter } = require('../providers/DmpemRouter');
    const endpoints = RpcPoolManager.getEndpoints();
    const statsList: any[] = [];
    const prs: Record<string, number> = {};
    for (const ep of endpoints) {
      const used = await RpcPoolManager.getCreditsUsed(ep.name);
      statsList.push({
        name: ep.name,
        latencyMs: ep.latencyMs,
        failureRate: ep.failureRate,
        consecutiveFailures: ep.consecutiveFailures,
        budgetLimit: ep.budgetLimit,
        creditsUsed: used,
        state: ep.state || 'HEALTHY',
        lastStateTransition: ep.lastStateTransition || Date.now(),
      });
      prs[ep.name] = Math.round((1.0 - ep.failureRate) * 100);
    }
    const routingEntropy = DmpemRouter.calculateRoutingEntropy(statsList);

    const requestCountsRaw = await redis.hgetall('pulse:health:request_counts_hash').catch(() => null);
    let totalRpcRequests = 0;
    if (requestCountsRaw && Object.keys(requestCountsRaw).length > 0) {
      try {
        totalRpcRequests = Object.values(requestCountsRaw).reduce((a: number, b: any) => a + (parseInt(b, 10) || 0), 0);
      } catch {}
    } else {
      const legacyRaw = await redis.get('pulse:health:request_counts').catch(() => null);
      if (legacyRaw) {
        try {
          const counts = JSON.parse(legacyRaw);
          totalRpcRequests = Object.values(counts).reduce((a: any, b: any) => a + b, 0) as number;
        } catch {}
      }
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
      rejections: {
        total: totalRejections,
        ranking: rankingList,
        nearMisses: nearMissesList
      },
      progressionsEarlyTotal: pEarly,
      progressionsLateTotal: pLate,
      falseProgressionsEarly: fEarly,
      falseProgressionsLate: fLate,
      earlyFpr,
      lateFpr,
      regime: regimeName,
      earlyRFpr,
      lateRFpr,
      emcr,
      hcSurvivalRate,
      avgRealizedPnL,
      avgEg,
      omr,
      avgExecPnL,
      avgEer,
      avgRaEer,
      totalExposure,
      dmpem: {
        car,
        dei,
        routingEntropy,
        prs
      },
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
