import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';
import Token from '../models/Token';
import { RpcPoolManager } from './RpcPoolManager';
import axios from 'axios';
import { MetricsCollector } from '../shared/metrics';
import { PublicKey, Connection } from '@solana/web3.js';

export class SupplyResolver {
  private static locks = new Set<string>();

  /**
   * Resolves the total supply of a given token, checking Redis, Mongo, DexScreener API, and finally RPC.
   */
  public static async resolveSupply(mint: string): Promise<number> {
    const redis = QueueManager.getRedisConnection();
    const cacheKey = `pulse:token:supply:${mint}`;

    // 1. Check Redis Cache
    try {
      const cachedStr = await redis.get(cacheKey);
      if (cachedStr) {
        // Increment metric for cache hit
        await redis.incr('pulse:metrics:supply_resolver:cache_hit');
        return parseFloat(cachedStr);
      }
    } catch (e: any) {
      logger.error(`[SupplyResolver] Redis get error for ${mint}: ${e.message}`);
    }

    // Mutex lock to prevent stampede (Wait up to 5 seconds if someone else is resolving)
    if (this.locks.has(mint)) {
      await redis.incr('pulse:metrics:supply_resolver:lock_collision');
      await this.waitForLock(mint, 5000);
      try {
        const cachedStr = await redis.get(cacheKey);
        if (cachedStr) {
          await redis.incr('pulse:metrics:supply_resolver:lock_wait_success');
          return parseFloat(cachedStr);
        }
      } catch (e) {}
    }

    this.locks.add(mint);

    try {
      // 2. Check MongoDB
      const dbToken = await Token.findOne({ mint }).select('totalSupply').lean();
      if (dbToken && dbToken.totalSupply) {
        await redis.incr('pulse:metrics:supply_resolver:mongo_hit');
        await this.cacheSupply(cacheKey, dbToken.totalSupply);
        return dbToken.totalSupply;
      }

      // 3. Check DexScreener API
      const apiSupply = await this.fetchFromDexScreener(mint);
      if (apiSupply !== null) {
        await redis.incr('pulse:metrics:supply_resolver:api_hit');
        await this.persistSupply(mint, apiSupply);
        await this.cacheSupply(cacheKey, apiSupply);
        return apiSupply;
      }

      // 4. Fallback to RPC
      const rpcSupply = await this.fetchFromRpc(mint);
      if (rpcSupply !== null) {
        await redis.incr('pulse:metrics:supply_resolver:rpc_hit');
        await this.persistSupply(mint, rpcSupply);
        await this.cacheSupply(cacheKey, rpcSupply);
        return rpcSupply;
      }

      // If everything fails, default to 1 Billion (Pump.fun standard)
      const defaultSupply = 1_000_000_000;
      await this.persistSupply(mint, defaultSupply);
      await this.cacheSupply(cacheKey, defaultSupply);
      return defaultSupply;

    } finally {
      this.locks.delete(mint);
    }
  }

  private static async waitForLock(mint: string, maxWaitMs: number): Promise<void> {
    const start = Date.now();
    while (this.locks.has(mint)) {
      if (Date.now() - start > maxWaitMs) break;
      await new Promise(r => setTimeout(r, 50));
    }
  }

  private static async cacheSupply(cacheKey: string, supply: number) {
    try {
      const redis = QueueManager.getRedisConnection();
      // 30 days TTL (2592000 seconds)
      await redis.setex(cacheKey, 2592000, supply.toString());
    } catch (e: any) {
      logger.error(`[SupplyResolver] Failed to cache supply: ${e.message}`);
    }
  }

  private static async persistSupply(mint: string, supply: number) {
    try {
      await Token.updateOne(
        { mint },
        { $set: { totalSupply: supply } },
        { upsert: false } // We don't want to create a ghost token if it doesn't exist yet
      );
    } catch (e: any) {
      logger.error(`[SupplyResolver] Failed to persist supply in Mongo: ${e.message}`);
    }
  }

  private static async fetchFromDexScreener(mint: string): Promise<number | null> {
    try {
      const { data } = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
        timeout: 3000
      });
      if (data && data.pairs && data.pairs.length > 0) {
        const pair = data.pairs[0];
        // FDV = Price * TotalSupply => TotalSupply = FDV / Price
        if (pair.fdv && pair.priceUsd) {
          const price = parseFloat(pair.priceUsd);
          const fdv = parseFloat(pair.fdv);
          if (price > 0 && fdv > 0) {
            const calculatedSupply = fdv / price;
            // Return reasonably rounded supply (Tokens usually have integer supplies)
            return Math.round(calculatedSupply);
          }
        }
      }
      return null;
    } catch (e: any) {
      // Don't log full error to avoid spam on 429 or network errors
      return null;
    }
  }

  private static async fetchFromRpc(mint: string): Promise<number | null> {
    try {
      const supplyInfo = await RpcPoolManager.executeWithTierFallback(
        'analysis',
        'SupplyResolver.getTokenSupply',
        async (connection: Connection) => {
          return await connection.getTokenSupply(new PublicKey(mint));
        }
      );
      if (supplyInfo && supplyInfo.value && supplyInfo.value.uiAmount !== null) {
        return supplyInfo.value.uiAmount;
      }
      return null;
    } catch (e: any) {
      logger.error(`[SupplyResolver] Failed to fetch supply from RPC for ${mint}: ${e.message}`);
      return null;
    }
  }
}
