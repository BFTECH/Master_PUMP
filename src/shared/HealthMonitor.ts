import { logger } from './logger';
import SystemHealth from '../models/SystemHealth';
import { getPublicRpcStatus } from '../utils/rpcHealth';

export interface ProviderHealth {
  latencyMs: number;
  failureRate: number; // 0.0 to 1.0 (based on recent requests)
  isUp: boolean;
  lastChecked: Date;
}

export type ProviderName = 'helius' | 'alchemy' | 'pumpdev' | 'pumpportal';

class HealthMonitorService {
  private healthData: Record<ProviderName, ProviderHealth> = {
    helius: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
    alchemy: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
    pumpdev: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
    pumpportal: { latencyMs: 0, failureRate: 0, isUp: true, lastChecked: new Date() },
  };

  private recentResults: Record<ProviderName, boolean[]> = {
    helius: [],
    alchemy: [],
    pumpdev: [],
    pumpportal: [],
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
  }

  public getHealth(provider: ProviderName): ProviderHealth {
    return this.healthData[provider];
  }

  public getBestRpcProvider(): 'helius' | 'alchemy' {
    // If the background health check confirms the public RPC (Alchemy) is online/ok,
    // proactively clear recent failures to prevent sticky/permanent Helius lockouts.
    const pubStatus = getPublicRpcStatus();
    if (pubStatus && pubStatus.status === 'ok') {
      this.healthData.alchemy.failureRate = 0;
      this.healthData.alchemy.isUp = true;
      this.recentResults.alchemy = [];
      return 'alchemy';
    }

    const helius = this.healthData.helius;
    const alchemy = this.healthData.alchemy;

    // Prioritize Alchemy to save expensive Helius credits if Alchemy is healthy (failure rate <= 10%)
    if (alchemy.isUp && alchemy.failureRate <= 0.1) {
      return 'alchemy';
    }

    if (helius.isUp) return 'helius';
    return 'alchemy'; // Ultimate fallback
  }

  /**
   * Check if we are in event degradation mode (all RPCs failing)
   */
  public isDegradedMode(): boolean {
    return !this.healthData.helius.isUp && !this.healthData.alchemy.isUp;
  }

  private async persistHealth() {
    try {
      // Upsert into MongoDB
      await SystemHealth.findOneAndUpdate(
        { component: 'api_providers' },
        { 
          status: this.isDegradedMode() ? 'degraded' : 'healthy',
          details: this.healthData,
          lastUpdated: new Date()
        },
        { upsert: true, new: true }
      );
    } catch (error: any) {
      logger.warn('[HEALTH_MONITOR] Failed to persist health state:', error.message);
    }
  }
}

export const HealthMonitor = new HealthMonitorService();
