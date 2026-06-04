import { Connection } from '@solana/web3.js';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';

// Fail-fast timeout fetch wrapper for Connection configuration
const fetchWithTimeout = (url: string, options: any = {}) => {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), 6000); // 6s timeout limit
  return fetch(url, {
    ...options,
    signal: controller.signal
  }).finally(() => clearTimeout(id));
};

export interface RpcEndpoint {
  name: string;
  url: string;
  type: 'helius' | 'alchemy' | 'validationcloud' | 'getblock';
  connection: Connection;
  isUp: boolean;
  latencyMs: number;
  failureRate: number;
  recentResults: boolean[];
  budgetLimit: number; // daily credit/request limit
  consecutiveFailures: number; // fast circuit breaker
}

export type RpcTier = 'critical' | 'analysis' | 'monitoring' | 'helius_only';

class RpcPoolManagerService {
  private endpoints: RpcEndpoint[] = [];
  private readonly HISTORY_SIZE = 10;
  private readonly CIRCUIT_BREAKER_THRESHOLD = 3; // Mark endpoint down after 3 consecutive failures

  constructor() {
    this.initializePool();
    // V2: Heal/Reset circuit breakers every 60s to recover from transient network errors
    setInterval(() => {
      for (const endpoint of this.endpoints) {
        if (!endpoint.isUp) {
          logger.info(`[RpcPoolManager] 🔄 Circuit breaker reset/cooldown check for ${endpoint.name}`);
          endpoint.isUp = true;
          endpoint.consecutiveFailures = 0;
          endpoint.recentResults = [];
          endpoint.failureRate = 0;
        }
      }
    }, 60000);
  }

  private initializePool() {
    // 1. Add Validation Cloud endpoint FIRST (best latency, healthy, no 429s)
    if (config.validationCloudRpcUrl) {
      this.endpoints.push({
        name: 'validationcloud',
        url: config.validationCloudRpcUrl,
        type: 'validationcloud',
        connection: new Connection(config.validationCloudRpcUrl, {
          commitment: 'confirmed',
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 500000,
        consecutiveFailures: 0,
      });
    }

    // 2. Add Alchemy endpoint (fallback for general use)
    if (config.alchemyRpcUrl) {
      this.endpoints.push({
        name: 'alchemy',
        url: config.alchemyRpcUrl,
        type: 'alchemy',
        connection: new Connection(config.alchemyRpcUrl, {
          commitment: 'confirmed',
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 5000000,
        consecutiveFailures: 0,
      });
    }

    // 3. Add GetBlock endpoint
    if (config.getblockRpcUrl) {
      this.endpoints.push({
        name: 'getblock',
        url: config.getblockRpcUrl,
        type: 'getblock',
        connection: new Connection(config.getblockRpcUrl, {
          commitment: 'confirmed',
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 50000,
        consecutiveFailures: 0,
      });
    }

    // 4. Add Helius endpoints LAST (most expensive, reserved for DAS/enriched tx)
    config.heliusRpcUrls.forEach((url, index) => {
      const name = `helius_key_${index + 1}`;
      this.endpoints.push({
        name,
        url,
        type: 'helius',
        connection: new Connection(url, {
          commitment: 'confirmed',
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 140000,
        consecutiveFailures: 0,
      });
    });

    logger.info(`[RpcPoolManager] Initialized pool with ${this.endpoints.length} endpoints: ${this.endpoints.map(e => e.name).join(', ')}`);
  }

  private getTodayUtcString(): string {
    return new Date().toISOString().split('T')[0];
  }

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

  public async incrementCreditsUsed(endpointName: string, credits: number): Promise<void> {
    try {
      const redis = QueueManager.getRedisConnection();
      if (!redis) return;
      const today = this.getTodayUtcString();
      const key = `pulse:rpc_pool:budget:${endpointName}:${today}`;
      await redis.incrby(key, credits);
      await redis.expire(key, 86400 * 2);
    } catch (err: any) {
      // Non-fatal
    }
  }

  /**
   * Records failure or success of a request on a specific connection.
   * Uses a fast circuit breaker: 3 consecutive failures = mark down immediately.
   */
  public async recordResult(connection: Connection, success: boolean, latencyMs?: number, creditsUsed = 1) {
    const endpoint = this.endpoints.find(e => e.connection === connection || e.url === connection.rpcEndpoint);
    if (!endpoint) return;

    // Track budget usage
    if (success && creditsUsed > 0) {
      await this.incrementCreditsUsed(endpoint.name, creditsUsed);
    }

    // Fast circuit breaker
    if (success) {
      endpoint.consecutiveFailures = 0;
    } else {
      endpoint.consecutiveFailures++;
      if (endpoint.consecutiveFailures >= this.CIRCUIT_BREAKER_THRESHOLD) {
        endpoint.isUp = false;
        logger.warn(`[RpcPoolManager] ⚡ Circuit breaker OPEN for ${endpoint.name} after ${endpoint.consecutiveFailures} consecutive failures`);
      }
    }

    // Track health history
    const history = endpoint.recentResults;
    history.push(success);
    if (history.length > this.HISTORY_SIZE) {
      history.shift();
    }

    const failures = history.filter(v => !v).length;
    endpoint.failureRate = failures / history.length;

    // Only mark as down via failure rate if circuit breaker hasn't already done it
    if (endpoint.isUp) {
      endpoint.isUp = endpoint.failureRate <= 0.5;
    }

    if (latencyMs !== undefined) {
      endpoint.latencyMs = endpoint.latencyMs === 0 ? latencyMs : (endpoint.latencyMs * 0.7) + (latencyMs * 0.3);
    }

    // Also update health monitor for cross-process visibility
    const { HealthMonitor } = await import('../shared/HealthMonitor');
    const providerName: any = endpoint.type;
    HealthMonitor.recordResult(providerName, success, latencyMs);
  }

  public getEndpoints(): RpcEndpoint[] {
    return this.endpoints;
  }

  /**
   * Gets ordered candidates for a tier, respecting tier priorities.
   */
  private getCandidatesForTier(tier: RpcTier): RpcEndpoint[] {
    if (tier === 'critical') {
      // critical (transactions) -> Helius first, then ValidationCloud, then Alchemy, then GetBlock
      return [
        ...this.endpoints.filter(e => e.type === 'helius'),
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'getblock'),
      ];
    } else if (tier === 'analysis') {
      // analysis (heavy tx parsing) -> ValidationCloud first (healthy, low latency), then Alchemy, GetBlock, Helius last
      return [
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'getblock'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'monitoring') {
      // monitoring (balances, slot) -> ValidationCloud first, then Alchemy, GetBlock, Helius last
      return [
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'getblock'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'helius_only') {
      return this.endpoints.filter(e => e.type === 'helius');
    }
    return this.endpoints;
  }

  /**
   * Select the best endpoint from an array of candidates.
   * Preference: isUp > lower failureRate > lower latency.
   */
  private selectBestEndpoint(candidates: RpcEndpoint[]): RpcEndpoint {
    const sorted = [...candidates].sort((a, b) => {
      if (a.isUp !== b.isUp) return a.isUp ? -1 : 1;
      if (a.failureRate !== b.failureRate) return a.failureRate - b.failureRate;
      return (a.latencyMs || 0) - (b.latencyMs || 0);
    });
    return sorted[0];
  }

  /**
   * Resolves the best Connection for the given tier, considering health, latency, and daily budget.
   */
  public async getConnection(tier: RpcTier): Promise<Connection> {
    const candidates = this.getCandidatesForTier(tier);

    if (candidates.length === 0) {
      return this.endpoints[0]?.connection || new Connection('https://api.mainnet-beta.solana.com');
    }

    // Filter healthy candidates with remaining budget
    const healthyWithBudget: RpcEndpoint[] = [];
    for (const cand of candidates) {
      if (cand.isUp) {
        const used = await this.getCreditsUsed(cand.name);
        if (used < cand.budgetLimit * 0.9) {
          healthyWithBudget.push(cand);
        } else {
          logger.warn(`[RpcPoolManager] Endpoint ${cand.name} reached 90% budget (${used}/${cand.budgetLimit}). Skipping.`);
        }
      }
    }

    // Fallback chain: healthy+budget -> healthy -> any
    const finalPool = healthyWithBudget.length > 0
      ? healthyWithBudget
      : candidates.filter(e => e.isUp).length > 0
        ? candidates.filter(e => e.isUp)
        : candidates;

    const selected = this.selectBestEndpoint(finalPool);
    logger.debug(`[RpcPoolManager] Routed tier '${tier}' -> ${selected.name} (${selected.type})`);
    return selected.connection;
  }

  /**
   * Synchronous version — uses in-memory health only.
   */
  public getConnectionSync(tier: RpcTier): Connection {
    const candidates = this.getCandidatesForTier(tier);

    if (candidates.length === 0) {
      return this.endpoints[0]?.connection || new Connection('https://api.mainnet-beta.solana.com');
    }

    const healthy = candidates.filter(e => e.isUp);
    const pool = healthy.length > 0 ? healthy : candidates;
    return this.selectBestEndpoint(pool).connection;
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
   * Executes a task with tier-based routing and automatic cross-endpoint failover.
   * Key fix: each retry attempt picks a DIFFERENT endpoint if the previous one failed.
   */
  public async executeWithTierFallback<T>(
    tier: RpcTier,
    task: (connection: Connection) => Promise<T>,
    creditsCostEstimate = 1
  ): Promise<T> {
    const candidates = this.getCandidatesForTier(tier);
    const maxRetries = Math.min(candidates.length + 1, 5); // At most try all endpoints + 1
    let lastError: any = null;
    const triedEndpoints = new Set<string>();

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      // Find a connection we haven't tried yet, or fall back to best available
      let conn: Connection;
      const untried = candidates.filter(e => e.isUp && !triedEndpoints.has(e.name));
      
      if (untried.length > 0) {
        const selected = this.selectBestEndpoint(untried);
        conn = selected.connection;
        triedEndpoints.add(selected.name);
      } else {
        // All have been tried; fall back to async getConnection (includes budget check)
        conn = await this.getConnection(tier);
      }

      const start = Date.now();
      try {
        const result = await task(conn);
        await this.recordResult(conn, true, Date.now() - start, creditsCostEstimate);
        return result;
      } catch (error: any) {
        lastError = error;
        await this.recordResult(conn, false, Date.now() - start, 0);
        
        const endpointName = this.endpoints.find(e => e.connection === conn)?.name || 'unknown';
        logger.warn(`[RpcPoolManager] Attempt ${attempt + 1}/${maxRetries} failed on tier '${tier}' endpoint ${endpointName}: ${error.message}`);
        
        // Brief jittered delay before retry
        await new Promise(resolve => setTimeout(resolve, 300 + Math.random() * 200));
      }
    }

    logger.error(`[RpcPoolManager] All ${maxRetries} attempts exhausted for tier '${tier}'.`);
    throw lastError || new Error(`Failed execution on tier ${tier}`);
  }
}

export const RpcPoolManager = new RpcPoolManagerService();
