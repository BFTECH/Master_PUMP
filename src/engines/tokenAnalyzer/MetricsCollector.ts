import Token from '../../models/Token';
import Trade from '../../models/Trade';
import { NormalizedTrade } from '../../ingestion/types';
import { logger } from '../../shared/logger';
import { QueueManager } from '../../queue/QueueManager';
import { TokenMetricsUpdate } from './types';
import { DefiLlamaStub } from '../../providers/DefiLlamaStub';
import { riskAnalysisQueue } from '../../queue/queues';
import { MetricsCollector as SystemMetrics } from '../../shared/metrics';
import { SupplyResolver } from '../../providers/SupplyResolver';

export class MetricsCollector {
  /**
   * Process an incoming trade to update sliding-window metrics.
   */
  public static async handleTrade(event: NormalizedTrade): Promise<TokenMetricsUpdate | null> {
    try {
      const mint = event.mint;
      const redis = QueueManager.getRedisConnection();
      const now = Date.now();

      // 1. Get SOL Price from stub
      const marketConditions = await DefiLlamaStub.getMarketConditions();
      const solPriceUsd = marketConditions.solPriceUsd;

      // 2. Save trade to MongoDB
      const trade = new Trade({
        wallet: event.wallet,
        mint: event.mint,
        side: event.side,
        amountSol: event.amountSol,
        amountToken: event.amountToken,
        timestamp: event.timestamp || new Date(),
        source: event.source,
        txSignature: event.txSignature,
      });
      await trade.save();

      // 3. Find token in MongoDB
      const token = await Token.findOne({ mint });
      if (!token) {
        logger.warn(`[METRICS_COLLECTOR] Trade received for unregistered token: ${mint}`);
        return null;
      }

      // 4. Update virtual SOL in Redis (bonding curve liquidity tracking)
      const netSolKey = `pulse:token:${mint}:net_sol`;
      // Check if netSol exists in Redis, if not initialize from token liquidity or 30 SOL
      let netSolStr = await redis.get(netSolKey);
      if (!netSolStr) {
        // Initialize at 30 SOL (pump.fun starting virtual SOL)
        netSolStr = '30';
        await redis.set(netSolKey, netSolStr);
      }
      
      const change = event.side === 'buy' ? event.amountSol : -event.amountSol;
      const newNetSolStr = await redis.incrbyfloat(netSolKey, change);
      const newNetSol = parseFloat(newNetSolStr);
      // Ensure virtual SOL doesn't go below 30
      const virtualSol = Math.max(30, newNetSol);
      if (virtualSol !== newNetSol) {
        await redis.set(netSolKey, virtualSol.toString());
      }

      const liquidityUsd = virtualSol * solPriceUsd;

      // 5. Track slide window events in Redis (60s and 120s windows)
      const buysKey = `pulse:token:${mint}:buys`;
      const sellsKey = `pulse:token:${mint}:sells`;
      const volumeKey = `pulse:token:${mint}:volume`;

      if (event.side === 'buy') {
        await redis.zadd(buysKey, now, `${now}:${event.txSignature || Math.random()}`);
      } else {
        await redis.zadd(sellsKey, now, `${now}:${event.txSignature || Math.random()}`);
      }
      await redis.zadd(volumeKey, now, `${event.amountSol}:${now}:${event.txSignature || Math.random()}`);

      // Cleanup old entries (older than 120 seconds to compute velocity and momentum)
      const cleanupTime = now - 120000;
      await redis.zremrangebyscore(buysKey, '-inf', cleanupTime);
      await redis.zremrangebyscore(sellsKey, '-inf', cleanupTime);
      await redis.zremrangebyscore(volumeKey, '-inf', cleanupTime);

      // 6. Calculate Metrics
      // Buy velocity in last 60s
      const buyCount60s = await redis.zcount(buysKey, now - 60000, now);
      const sellCount60s = await redis.zcount(sellsKey, now - 60000, now);

      // Buy velocity in [now - 120s, now - 60s] for momentum
      const buyCountPrev60s = await redis.zcount(buysKey, now - 120000, now - 60000);
      const buyVelocity = buyCount60s;
      const momentum = buyCount60s - buyCountPrev60s; // Acceleration

      // Volume in last 60s
      const recentVolumeLogs = await redis.zrangebyscore(volumeKey, now - 60000, now);
      let volumeSol60s = 0;
      for (const log of recentVolumeLogs) {
        const parts = log.split(':');
        volumeSol60s += parseFloat(parts[0]) || 0;
      }

      // Calculate Market Cap
      let priceSol = 0;
      if (event.amountToken > 0) {
        priceSol = event.amountSol / event.amountToken;
      }
      const totalSupply = await SupplyResolver.resolveSupply(mint);
      const marketcapSol = priceSol * totalSupply;
      const marketcapUsd = marketcapSol * solPriceUsd;

      // Actual Holders Count — O(1) incremental tracking with Redis hash & set, fall back to DB aggregation when cold
      const holdersSetKey = `pulse:token:${mint}:holders`;
      const balancesHashKey = `pulse:token:${mint}:balances`;
      let holdersCount = 0;

      const cacheExists = await redis.exists(holdersSetKey);
      if (!cacheExists) {
        // Cold cache: populate via MongoDB aggregation
        const holdersData = await Trade.aggregate([
          { $match: { mint } },
          { $group: {
              _id: "$wallet",
              balance: {
                $sum: {
                  $cond: [{ $eq: ["$side", "buy"] }, "$amountToken", { $subtract: [0, "$amountToken"] }]
                }
              }
            }
          },
          { $match: { balance: { $gt: 0.01 } } }
        ]);

        if (holdersData.length > 0) {
          const pipeline = redis.pipeline();
          for (const h of holdersData) {
            pipeline.hset(balancesHashKey, h._id, h.balance.toString());
            pipeline.sadd(holdersSetKey, h._id);
          }
          pipeline.expire(balancesHashKey, 7200); // 2 hours TTL
          pipeline.expire(holdersSetKey, 7200);
          await pipeline.exec();
          holdersCount = holdersData.length;
        } else {
          // Initialize empty cache with short TTL to prevent DB hammering
          await redis.sadd(holdersSetKey, '__init__');
          await redis.expire(holdersSetKey, 60);
          holdersCount = 0;
        }
      } else {
        // Warm cache: increment balance and update holder set
        const change = event.side === 'buy' ? event.amountToken : -event.amountToken;
        const newBalStr = await redis.hincrbyfloat(balancesHashKey, event.wallet, change);
        const newBal = parseFloat(newBalStr);
        
        if (newBal > 0.01) {
          await redis.sadd(holdersSetKey, event.wallet);
        } else {
          await redis.srem(holdersSetKey, event.wallet);
        }
        
        // Clean up dummy initialization key
        await redis.srem(holdersSetKey, '__init__');
        
        holdersCount = await redis.scard(holdersSetKey);
      }

      // 7. Update Token document in DB
      token.marketcap = marketcapUsd;
      token.liquidity = liquidityUsd;
      token.holders = holdersCount;
      token.buyVelocity = buyVelocity;
      token.momentum = momentum;
      token.lastUpdatedAt = new Date();

      // 8. Save snapshot in metrics[] if 60s lock is available (consolidated into single save to avoid race condition)
      const snapshotLockKey = `pulse:token:${mint}:snapshot_lock`;
      const locked = await redis.set(snapshotLockKey, '1', 'PX', 59000, 'NX');
      if (locked === 'OK') {
        logger.debug(`[METRICS_COLLECTOR] Saving 60s metrics snapshot for ${token.symbol} (${mint})`);
        token.metrics.push({
          timestamp: new Date(),
          marketcap: marketcapUsd,
          liquidity: liquidityUsd,
          holders: holdersCount,
          buyCount: buyCount60s,
          sellCount: sellCount60s,
          volume: volumeSol60s,
        });

        // Limit the metrics array size to last 60 snapshots to avoid document bloating
        if (token.metrics.length > 60) {
          token.metrics.shift();
        }
      }

      // Single atomic save — eliminates race condition from previous double save()
      await token.save();

      // 9. Enqueue to Risk analysis (P3: throttle — max 1 job per token per 30s)
      const riskThrottleKey = `pulse:risk:throttle:${mint}`;
      const confidence = token.confidenceScore || 0;
      
      let isSpike = (volumeSol60s > 10 || buyVelocity > 15) && confidence >= 0.3;
      try {
        const { MarketRegimeManager } = await import('../alpha/MarketRegimeManager');
        const regimeParams = await MarketRegimeManager.getActiveParameters();
        if (regimeParams.eventBumpIgnored && confidence < 0.6) {
          isSpike = false;
          logger.info(`[METRICS_COLLECTOR] Event-driven bump ignored by Market Regime Policy for ${mint} (Conf: ${confidence.toFixed(2)})`);
        }
      } catch (err: any) {
        logger.error(`[METRICS_COLLECTOR] Error loading regime parameters:`, err.message);
      }

      let shouldEnqueue = false;
      if (isSpike) {
        logger.info(`[METRICS_COLLECTOR] Event-driven bump triggered for ${token.symbol || mint} (Vol: ${volumeSol60s.toFixed(2)} SOL, Buys: ${buyVelocity}, Conf: ${confidence.toFixed(2)}). Bypassing throttle.`);
        shouldEnqueue = true;
        await redis.set(riskThrottleKey, '1', 'PX', 30000);
      } else {
        const canEnqueueRisk = await redis.set(riskThrottleKey, '1', 'PX', 30000, 'NX');
        if (canEnqueueRisk === 'OK') {
          shouldEnqueue = true;
        }
      }

      if (shouldEnqueue) {
        const existingJob = await riskAnalysisQueue.getJob(`risk-analysis__${mint}`);
        if (!existingJob) {
          await riskAnalysisQueue.add('risk-analysis', { mint }, { jobId: `risk-analysis__${mint}`, removeOnComplete: true, removeOnFail: true });
        } else {
          logger.debug(`[METRICS_COLLECTOR] Job risk-analysis__${mint} already exists in queue. Skipping duplicate enqueue.`);
        }
      } else {
        logger.debug(`[METRICS_COLLECTOR] Risk analysis throttled for ${mint}`);
      }

      return {
        mint,
        ageMs: now - token.firstSeenAt.getTime(),
        marketcap: marketcapUsd,
        liquidity: liquidityUsd,
        holders: holdersCount,
        buyVelocity,
        momentum,
        buyCount60s,
        sellCount60s,
        volume60s: volumeSol60s,
      };
    } catch (error: any) {
      logger.error(`[METRICS_COLLECTOR] Error processing trade metrics for ${event.mint}:`, error.message);
      SystemMetrics.incrementError('METRICS_COLLECTOR');
      return null;
    }
  }
}
