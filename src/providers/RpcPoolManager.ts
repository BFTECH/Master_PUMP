import { Connection } from '@solana/web3.js';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';

export interface RpcEndpoint {
  name: string;
  url: string;
  type: 'helius' | 'alchemy' | 'validationcloud';
  connection: Connection;
  isUp: boolean;
  latencyMs: number;
  failureRate: number;
  recentResults: boolean[];
  budgetLimit: number; // daily credit/request limit
}

export type RpcTier = 'critical' | 'analysis' | 'monitoring' | 'helius_only';

class RpcPoolManagerService {
  private endpoints: RpcEndpoint[] = [];
  private readonly HISTORY_SIZE = 10;

  constructor() {
    this.initializePool();
  }

  private initializePool() {
    // 1. Add Helius endpoints
    config.heliusRpcUrls.forEach((url, index) => {
      const name = `helius_key_${index + 1}`;
      this.endpoints.push({
        name,
        url,
        type: 'helius',
        connection: new Connection(url, 'confirmed'),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 140000, // 140K credits (leaves a 10K safety buffer from 150K free tier limit)
      });
    });

    // 2. Add Alchemy endpoint
    if (config.alchemyRpcUrl) {
      this.endpoints.push({
        name: 'alchemy',
        url: config.alchemyRpcUrl,
        type: 'alchemy',
        connection: new Connection(config.alchemyRpcUrl, 'confirmed'),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 5000000, // 5M CUs (extremely high, practically unlimited for us)
      });
    }

    // 3. Add Validation Cloud endpoint
    if (config.validationCloudRpcUrl) {
      this.endpoints.push({
        name: 'validationcloud',
        url: config.validationCloudRpcUrl,
        type: 'validationcloud',
        connection: new Connection(config.validationCloudRpcUrl, 'confirmed'),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 500000, // 500K requests/day
      });
    }

    logger.info(`[RpcPoolManager] Initialized pool with ${this.endpoints.length} endpoints`);
  }

  /**
   * Helper to get the current date string in UTC (YYYY-MM-DD)
   */
  private getTodayUtcString(): string {
    return new Date().toISOString().split('T')[0];
  }

  /**
   * Get the current budget usage for an endpoint from Redis
   */
  public async getCreditsUsed(endpointName: string): Promise<number> {
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return 0;
      const today = this.getTodayUtcString();
      const key = `pulse:rpc_pool:budget:${endpointName}:${today}`;
      const val = await redis.get(key);
      return val ? parseInt(val, 10) : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Increment budget usage in Redis
   */
  public async incrementCreditsUsed(endpointName: string, credits: number): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return;
      const today = this.getTodayUtcString();
      const key = `pulse:rpc_pool:budget:${endpointName}:${today}`;
      await redis.incrby(key, credits);
      await redis.expire(key, 86400 * 2); // 2 days TTL
    } catch (err: any) {
      // Non-fatal
    }
  }

  /**
   * Records failure or success of a request on a specific connection
   */
  public async recordResult(connection: Connection, success: boolean, latencyMs?: number, creditsUsed = 1) {
    const endpoint = this.endpoints.find(e => e.connection === connection || e.url === connection.rpcEndpoint);
    if (!endpoint) return;

    // Track budget usage
    if (success && creditsUsed > 0) {
      await this.incrementCreditsUsed(endpoint.name, creditsUsed);
    }

    // Track health
    const history = endpoint.recentResults;
    history.push(success);
    if (history.length > this.HISTORY_SIZE) {
      history.shift();
    }

    const failures = history.filter(v => !v).length;
    endpoint.failureRate = failures / history.length;
    endpoint.isUp = endpoint.failureRate <= 0.5;

    if (latencyMs !== undefined) {
      endpoint.latencyMs = endpoint.latencyMs === 0 ? latencyMs : (endpoint.latencyMs * 0.7) + (latencyMs * 0.3);
    }

    // Also update health monitor to ensure cross-process visibility
    const { HealthMonitor } = await import('../shared/HealthMonitor');
    let providerName: any = endpoint.type;
    if (endpoint.type === 'helius') {
      providerName = 'helius';
    } else if (endpoint.type === 'alchemy') {
      providerName = 'alchemy';
    }
    HealthMonitor.recordResult(providerName, success, latencyMs);
  }

  /**
   * Gets the list of configured endpoints and their real-time stats
   */
  public getEndpoints(): RpcEndpoint[] {
    return this.endpoints;
  }

  /**
   * Resolves the best Connection for the given tier, considering health, latency, and daily budget.
   */
  public async getConnection(tier: RpcTier): Promise<Connection> {
    // 1. Get candidate endpoints based on the tier priority
    let candidates: RpcEndpoint[] = [];

    if (tier === 'critical') {
      // critical (transactions) -> Helius first, then Alchemy, then Validation Cloud
      candidates = [
        ...this.endpoints.filter(e => e.type === 'helius'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
      ];
    } else if (tier === 'analysis') {
      // analysis (heavy tx parsing) -> Alchemy / Validation Cloud first, Helius as last resort
      candidates = [
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'monitoring') {
      // monitoring (balances, slot) -> Validation Cloud / Alchemy first, Helius as last resort
      candidates = [
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'helius_only') {
      // helius_only (DAS, priority fees) -> Helius only
      candidates = this.endpoints.filter(e => e.type === 'helius');
    }

    // If no candidate exists in the configured endpoints, return standard connection
    if (candidates.length === 0) {
      return this.endpoints[0]?.connection || new Connection('https://api.mainnet-beta.solana.com');
    }

    // 2. Filter candidates that are up (healthy) and have remaining budget
    const healthyWithBudget: RpcEndpoint[] = [];
    for (const cand of candidates) {
      if (cand.isUp) {
        const used = await this.getCreditsUsed(cand.name);
        // Ensure we haven't crossed 90% of the daily budget
        if (used < cand.budgetLimit * 0.9) {
          healthyWithBudget.push(cand);
        } else {
          logger.warn(`[RpcPoolManager] Endpoint ${cand.name} reached 90% of daily budget limit (${used}/${cand.budgetLimit}). Excluding from normal routing.`);
        }
      }
    }

    // 3. Fallback to just healthy candidates if all candidates have exhausted budget
    const finalSelectionPool = healthyWithBudget.length > 0 
      ? healthyWithBudget 
      : candidates.filter(e => e.isUp);

    // 4. Fallback to absolutely any candidate if all are marked down
    const fallbackPool = finalSelectionPool.length > 0 
      ? finalSelectionPool 
      : candidates;

    // 5. Select endpoint within the pool using weighted round-robin or simple round-robin.
    // To make it robust: select the one with the lowest failure rate and lowest latency.
    // For similar stats, we randomly pick or round-robin. Let's do weight based on (1 / (1 + latency)) if latency is known,
    // otherwise default to a random selection among the top best endpoints.
    fallbackPool.sort((a, b) => {
      // Sort by isUp (true first), then failureRate (lower first), then latency (lower first)
      if (a.isUp !== b.isUp) return a.isUp ? -1 : 1;
      if (a.failureRate !== b.failureRate) return a.failureRate - b.failureRate;
      return (a.latencyMs || 0) - (b.latencyMs || 0);
    });

    const selected = fallbackPool[0];
    logger.debug(`[RpcPoolManager] Routed tier '${tier}' to endpoint: ${selected.name} (${selected.type})`);
    return selected.connection;
  }

  /**
   * Synchronous version of getConnection (does not query Redis for budgets, but checks in-memory health).
   */
  public getConnectionSync(tier: RpcTier): Connection {
    let candidates: RpcEndpoint[] = [];

    if (tier === 'critical') {
      candidates = [
        ...this.endpoints.filter(e => e.type === 'helius'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
      ];
    } else if (tier === 'analysis') {
      candidates = [
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'monitoring') {
      candidates = [
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'helius_only') {
      candidates = this.endpoints.filter(e => e.type === 'helius');
    }

    if (candidates.length === 0) {
      return this.endpoints[0]?.connection || new Connection('https://api.mainnet-beta.solana.com');
    }

    const finalPool = candidates.filter(e => e.isUp);
    const fallbackPool = finalPool.length > 0 ? finalPool : candidates;

    fallbackPool.sort((a, b) => {
      if (a.isUp !== b.isUp) return a.isUp ? -1 : 1;
      if (a.failureRate !== b.failureRate) return a.failureRate - b.failureRate;
      return (a.latencyMs || 0) - (b.latencyMs || 0);
    });

    return fallbackPool[0].connection;
  }

  /**
   * Helper to get a healthy Helius URL from the pool.
   */
  public getHeliusUrl(): string {
    const heliusEndpoints = this.endpoints.filter(e => e.type === 'helius' && e.isUp);
    const pool = heliusEndpoints.length > 0 ? heliusEndpoints : this.endpoints.filter(e => e.type === 'helius');
    if (pool.length === 0) {
      return config.heliusRpcUrl;
    }
    const selected = pool[Math.floor(Math.random() * pool.length)];
    return selected.url;
  }

  /**
   * Executes a task using a connection retrieved for a specific tier, and handles fallback/retries automatically.
   */
  public async executeWithTierFallback<T>(
    tier: RpcTier,
    task: (connection: Connection) => Promise<T>,
    creditsCostEstimate = 1
  ): Promise<T> {
    let attempt = 0;
    const maxRetries = 3;
    let lastError: any = null;

    while (attempt < maxRetries) {
      const conn = await this.getConnection(tier);
      const start = Date.now();
      try {
        const result = await task(conn);
        await this.recordResult(conn, true, Date.now() - start, creditsCostEstimate);
        return result;
      } catch (error: any) {
        attempt++;
        lastError = error;
        await this.recordResult(conn, false, Date.now() - start, 0);
        logger.warn(`[RpcPoolManager] Attempt ${attempt} failed on tier ${tier} with endpoint ${conn.rpcEndpoint}: ${error.message}`);
        
        // Wait briefly with jitter before retry
        await new Promise(resolve => setTimeout(resolve, 500 + Math.random() * 200));
      }
    }

    logger.error(`[RpcPoolManager] Exceeded maximum retry attempts for tier ${tier}.`);
    throw lastError || new Error(`Failed execution on tier ${tier}`);
  }
}

export const RpcPoolManager = new RpcPoolManagerService();
