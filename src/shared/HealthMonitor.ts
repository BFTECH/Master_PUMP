import { logger } from './logger';
import SystemHealth from '../models/SystemHealth';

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

  /**
   * Returns the best available RPC provider based on health metrics.
   */
  public getBestRpcProvider(): 'helius' | 'alchemy' {
    const helius = this.healthData.helius;
    const alchemy = this.healthData.alchemy;

    if (!helius.isUp && alchemy.isUp) return 'alchemy';
    if (helius.isUp && !alchemy.isUp) return 'helius';
    if (!helius.isUp && !alchemy.isUp) return 'helius'; // Both down, fallback to helius

    // Both are up, pick the one with lowest failure rate, then latency
    if (helius.failureRate < alchemy.failureRate) return 'helius';
    if (alchemy.failureRate < helius.failureRate) return 'alchemy';

    return helius.latencyMs <= alchemy.latencyMs ? 'helius' : 'alchemy';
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
