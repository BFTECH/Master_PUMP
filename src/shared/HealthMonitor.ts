import { logger } from './logger';
import SystemHealth from '../models/SystemHealth';
import { getPublicRpcStatus, getHeliusRpcStatus } from '../utils/rpcHealth';
import { QueueManager } from '../queue/QueueManager';

export interface ProviderHealth {
  latencyMs: number;
  failureRate: number; // 0.0 to 1.0 (based on recent requests)
  isUp: boolean;
  lastChecked: Date;
}

export type ProviderName = 'helius' | 'alchemy' | 'pumpdev' | 'pumpportal' | 'validationcloud' | 'getblock';

class HealthMonitorService {
  private healthData: Record<ProviderName, ProviderHealth> = {
    helius: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
    alchemy: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
    pumpdev: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
    pumpportal: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
    validationcloud: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
    getblock: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
  };

  private recentResults: Record<ProviderName, boolean[]> = {
    helius: [],
    alchemy: [],
    pumpdev: [],
    pumpportal: [],
    validationcloud: [],
    getblock: [],
  };

  private readonly HISTORY_SIZE = 10;

  constructor() {
    // Persist health state periodically
    setInterval(() => this.persistHealth(), 60000);
  }

  /**
   * Record the result of an API call to a provider.
   */
  public recordResult(provider: ProviderName, success: boolean, latencyMs?: number) {
    const history = this.recentResults[provider];
    if (!history) return;

    history.push(success);
    if (history.length > this.HISTORY_SIZE) {
      history.shift();
    }

    const failures = history.filter((v) => !v).length;
    const failureRate = failures / history.length;

    const data = this.healthData[provider];
    data.failureRate = failureRate;
    // Mark as down if failure rate is > 50% over the last HISTORY_SIZE calls
    data.isUp = failureRate <= 0.5;
    
    if (latencyMs !== undefined) {
      // Exponential moving average for latency
      data.latencyMs = data.latencyMs === 0 ? latencyMs : (data.latencyMs * 0.7) + (latencyMs * 0.3);
    }
    
    data.lastChecked = new Date();

    // Persist to Redis so other PM2 processes (e.g. Bot) can read this data
    this.persistToRedis().catch(err =>
      logger.warn('[HEALTH_MONITOR] Failed to persist to Redis:', err.message)
    );
  }

  public getHealth(provider: ProviderName): ProviderHealth {
    return this.healthData[provider];
  }

  public getBestRpcProvider(): 'helius' | 'alchemy' | 'validationcloud' {
    // Proactively clear recent failures if the background health check confirms the RPC is online/ok
    const heliusStatus = getHeliusRpcStatus();
    if (heliusStatus && heliusStatus.status === 'ok') {
      this.healthData.helius.failureRate = 0;
      this.healthData.helius.isUp = true;
      this.recentResults.helius = [];
    }

    const pubStatus = getPublicRpcStatus();
    if (pubStatus && pubStatus.status === 'ok') {
      this.healthData.alchemy.failureRate = 0;
      this.healthData.alchemy.isUp = true;
      this.recentResults.alchemy = [];
      this.healthData.validationcloud.failureRate = 0;
      this.healthData.validationcloud.isUp = true;
      this.recentResults.validationcloud = [];
    }

    const helius = this.healthData.helius;
    const alchemy = this.healthData.alchemy;
    const vc = this.healthData.validationcloud;

    // Prioritize Alchemy / ValidationCloud for general purposes if they are up to save Helius credits
    if (alchemy.isUp) {
      return 'alchemy';
    }

    if (vc.isUp) {
      return 'validationcloud';
    }

    if (helius.isUp) {
      return 'helius';
    }

    return 'alchemy'; // Ultimate fallback
  }

  /**
   * Check if we are in event degradation mode (all RPCs failing)
   */
  public isDegradedMode(): boolean {
    return !this.healthData.helius.isUp && !this.healthData.alchemy.isUp && !this.healthData.validationcloud.isUp;
  }

  private async persistHealth() {
    try {
      // Upsert into MongoDB using 'key' which matches the SystemHealth schema's unique field
      await SystemHealth.findOneAndUpdate(
        { key: 'api_providers' },
        { 
          status: this.isDegradedMode() ? 'degraded' : 'healthy',
          details: this.healthData,
          lastUpdated: new Date()
        },
        { upsert: true, new: true }
      );
    } catch (error: any) {
      logger.warn('[HEALTH_MONITOR] Failed to persist health state:', error?.message || error?.code || String(error));
    }
  }

  /**
   * Persist current provider health data to Redis for cross-process sharing.
   * Called automatically after each recordResult() update.
   */
  private async persistToRedis(): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      const data = {
        helius: {
          latencyMs: this.healthData.helius.latencyMs,
          failureRate: this.healthData.helius.failureRate,
          isUp: this.healthData.helius.isUp,
          lastChecked: this.healthData.helius.lastChecked.toISOString(),
        },
        alchemy: {
          latencyMs: this.healthData.alchemy.latencyMs,
          failureRate: this.healthData.alchemy.failureRate,
          isUp: this.healthData.alchemy.isUp,
          lastChecked: this.healthData.alchemy.lastChecked.toISOString(),
        },
        validationcloud: {
          latencyMs: this.healthData.validationcloud.latencyMs,
          failureRate: this.healthData.validationcloud.failureRate,
          isUp: this.healthData.validationcloud.isUp,
          lastChecked: this.healthData.validationcloud.lastChecked.toISOString(),
        },
      };
      await redis.set('pulse:health:providers', JSON.stringify(data), 'EX', 300);
    } catch (error: any) {
      // Non-fatal — Redis might not be available during startup
    }
  }

  /**
   * Load provider health data from Redis (written by Ingestion/Workers processes).
   * Used by the Bot process to display real cross-process provider stats.
   */
  public async loadFromRedis(): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      const raw = await redis.get('pulse:health:providers');
      if (!raw) return;

      const data = JSON.parse(raw);
      for (const provider of ['helius', 'alchemy', 'validationcloud'] as const) {
        if (data[provider]) {
          this.healthData[provider].latencyMs = data[provider].latencyMs ?? 0;
          this.healthData[provider].failureRate = data[provider].failureRate ?? 0;
          this.healthData[provider].isUp = data[provider].isUp ?? true;
          this.healthData[provider].lastChecked = new Date(data[provider].lastChecked || 0);
        }
      }
    } catch (error: any) {
      logger.warn('[HEALTH_MONITOR] Failed to load provider health from Redis:', error.message);
    }
  }

  /**
   * Atomic increment of request counts in Redis.
   */
  public async incrementRequestCount(provider: ProviderName, amount = 1): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return;
      await redis.hincrby('pulse:health:request_counts_hash', provider, amount);
      await redis.expire('pulse:health:request_counts_hash', 86400 * 2); // 2 days expiration
    } catch (error: any) {
      // Non-fatal
    }
  }

  /**
   * Persist provider request counts to Redis. Called by ProviderManager.
   */
  public async persistRequestCounts(counts: Record<ProviderName, number>): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      // Also write to hash to migrate
      for (const [key, val] of Object.entries(counts)) {
        await redis.hset('pulse:health:request_counts_hash', key, val.toString());
      }
      await redis.expire('pulse:health:request_counts_hash', 86400 * 2);
      await redis.set('pulse:health:request_counts', JSON.stringify(counts), 'EX', 300);
    } catch (error: any) {
      // Non-fatal
    }
  }

  /**
   * Load provider request counts from Redis. Used by the Bot process.
   */
  public async loadRequestCounts(): Promise<Record<ProviderName, number>> {
    try {
      const redis = QueueManager.getRedisConnection();
      const raw = await redis.hgetall('pulse:health:request_counts_hash');
      const counts: Record<ProviderName, number> = { helius: 0, alchemy: 0, validationcloud: 0, pumpdev: 0, pumpportal: 0, getblock: 0 };
      if (raw && Object.keys(raw).length > 0) {
        for (const [key, val] of Object.entries(raw)) {
          counts[key as ProviderName] = parseInt(val as string, 10) || 0;
        }
        return counts;
      }
      // Fallback to legacy string key if hash is not populated yet
      const legacyRaw = await redis.get('pulse:health:request_counts');
      if (!legacyRaw) return counts;
      return JSON.parse(legacyRaw);
    } catch {
      return { helius: 0, alchemy: 0, validationcloud: 0, pumpdev: 0, pumpportal: 0, getblock: 0 };
    }
  }
}

export const HealthMonitor = new HealthMonitorService();

