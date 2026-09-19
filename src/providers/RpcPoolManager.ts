import { Connection } from '@solana/web3.js';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';
import { DmpemRouter, CircuitBreakerState, ProviderStats } from './DmpemRouter';
import { globalRpcBucket, TokenBucket } from '../utils/rpcRateLimiter';
import { HealthMonitor } from '../shared/HealthMonitor'; // BUG-5 FIX: Static import instead of dynamic
import { registerRpcError } from '../utils/rpcHealth';

const PROVIDER_LIMITS: Record<string, { maxTokens: number; refillRate: number }> = {
  validationcloud: { maxTokens: 12, refillRate: 10 }, // ValidationCloud: healthy, low latency
  alchemy:         { maxTokens: 20, refillRate: 15 }, // Alchemy: 500 CU/s, use 15 req/s refill
  getblock:        { maxTokens:  5, refillRate:  2 }, // Shyft/GetBlock: 2 req/s refill
  helius:          { maxTokens:  8, refillRate:  8 }, // Helius Free: 10 req/s hard cap — burst to 8 only
  quicknode:       { maxTokens:  5, refillRate:  5 }, // QuickNode: Reduced to 5 req/s to avoid 429
};

// Fail-fast timeout fetch wrapper factory for Connection configuration.
// The fetch ceiling is the max across tiers so heavy analysis calls aren't cut
// short; per-tier deadlines are enforced in executeWithTierFallback.
const makeFetchWithTimeout = (timeoutMs: number) => (url: string, options: any = {}) => {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, {
    ...options,
    signal: controller.signal
  }).finally(() => clearTimeout(id));
};
const RPC_FETCH_TIMEOUT_MS = Math.max(config.rpcTimeoutMs, config.rpcTimeoutAnalysisMs);
const fetchWithTimeout = makeFetchWithTimeout(RPC_FETCH_TIMEOUT_MS);

export interface RpcEndpoint {
  name: string;
  url: string;
  type: 'helius' | 'alchemy' | 'validationcloud' | 'getblock' | 'quicknode';
  connection: Connection;
  isUp: boolean;
  latencyMs: number;
  failureRate: number;
  recentResults: boolean[];
  budgetLimit: number; // daily credit/request limit
  consecutiveFailures: number; // fast circuit breaker
  state: CircuitBreakerState;
  lastStateTransition: number;
  creditsUsed: number;
}

export type RpcTier = 'critical' | 'analysis' | 'monitoring' | 'parsing' | 'helius_only';

class RpcPoolManagerService {
  private endpoints: RpcEndpoint[] = [];
  private readonly HISTORY_SIZE = 10;
  private readonly QUARANTINE_COOLDOWN_MS = 60_000; // matches the quarantine cooldown reset interval
  private limiters: Record<string, TokenBucket> = {};

  constructor() {
    this.initializePool();
    // V2: Heal/Reset circuit breakers every 60s to recover from transient network errors
    setInterval(() => {
      for (const endpoint of this.endpoints) {
        if (!endpoint.isUp || endpoint.state !== 'HEALTHY') {
          // BUG-5 FIX: Ensure we respect the quarantine cooldown of at least 60 seconds
          const timeSinceTransition = Date.now() - (endpoint.lastStateTransition || 0);
          if (timeSinceTransition >= this.QUARANTINE_COOLDOWN_MS) {
            logger.info(`[RpcPoolManager] 🔄 Circuit breaker reset/cooldown expired for ${endpoint.name}`);
            endpoint.isUp = true;
            endpoint.consecutiveFailures = 0;
            endpoint.recentResults = [];
            endpoint.failureRate = 0;
            endpoint.state = 'HEALTHY';
            endpoint.lastStateTransition = Date.now();
          } else {
            logger.debug(`[RpcPoolManager] ⏳ Skipping reset for ${endpoint.name}, still in quarantine cooldown`);
          }
        }
      }
    }, this.QUARANTINE_COOLDOWN_MS);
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
          disableRetryOnRateLimit: true,
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 500000,
        consecutiveFailures: 0,
        state: 'HEALTHY',
        lastStateTransition: Date.now(),
        creditsUsed: 0,
      });
    }

    // 2. Add QuickNode endpoint
    if (config.quicknodeRpcUrl) {
      this.endpoints.push({
        name: 'quicknode',
        url: config.quicknodeRpcUrl,
        type: 'quicknode',
        connection: new Connection(config.quicknodeRpcUrl, {
          commitment: 'confirmed',
          disableRetryOnRateLimit: true,
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 5000000,
        consecutiveFailures: 0,
        state: 'HEALTHY',
        lastStateTransition: Date.now(),
        creditsUsed: 0,
      });
    }

    // 3. Add Alchemy endpoint (fallback for general use)
    if (config.alchemyRpcUrl) {
      this.endpoints.push({
        name: 'alchemy',
        url: config.alchemyRpcUrl,
        type: 'alchemy',
        connection: new Connection(config.alchemyRpcUrl, {
          commitment: 'confirmed',
          disableRetryOnRateLimit: true,
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 5000000,
        consecutiveFailures: 0,
        state: 'HEALTHY',
        lastStateTransition: Date.now(),
        creditsUsed: 0,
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
          disableRetryOnRateLimit: true,
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 50000,
        consecutiveFailures: 0,
        state: 'HEALTHY',
        lastStateTransition: Date.now(),
        creditsUsed: 0,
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
          disableRetryOnRateLimit: true,
          fetch: fetchWithTimeout as any
        }),
        isUp: true,
        latencyMs: 0,
        failureRate: 0,
        recentResults: [],
        budgetLimit: 140000,
        consecutiveFailures: 0,
        state: 'HEALTHY',
        lastStateTransition: Date.now(),
        creditsUsed: 0,
      });
    });

    // Initialize endpoint-specific rate limiters
    for (const endpoint of this.endpoints) {
      const limit = PROVIDER_LIMITS[endpoint.type] || { maxTokens: 10, refillRate: 5 };
      const redisKey = `pulse:rate_limit:rpc:${endpoint.name}`;
      this.limiters[endpoint.name] = new TokenBucket(redisKey, limit.maxTokens, limit.refillRate);
    }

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
   */
  public async recordResult(connection: Connection, success: boolean, latencyMs?: number, creditsUsed = 1) {
    const endpoint = this.endpoints.find(e => e.connection === connection || e.url === connection.rpcEndpoint);
    if (!endpoint) return;

    // Track budget usage
    if (success && creditsUsed > 0) {
      await this.incrementCreditsUsed(endpoint.name, creditsUsed);
      endpoint.creditsUsed = (endpoint.creditsUsed || 0) + creditsUsed;
    }

    // BUG-5 FIX: Use static import (top of file) instead of dynamic import on every RPC call
    const providerName: any = endpoint.type;
    await HealthMonitor.incrementRequestCount(providerName, 1);

    // Track health history
    const history = endpoint.recentResults;
    history.push(success);
    if (history.length > this.HISTORY_SIZE) {
      history.shift();
    }

    const failures = history.filter(v => !v).length;
    endpoint.failureRate = failures / history.length;

    if (latencyMs !== undefined) {
      endpoint.latencyMs = endpoint.latencyMs === 0 ? latencyMs : (endpoint.latencyMs * 0.7) + (latencyMs * 0.3);
    }

    // DMPEM Adaptive Circuit Breaker integration
    const stats: ProviderStats = {
      name: endpoint.name,
      latencyMs: endpoint.latencyMs,
      failureRate: endpoint.failureRate,
      consecutiveFailures: endpoint.consecutiveFailures,
      budgetLimit: endpoint.budgetLimit,
      creditsUsed: endpoint.creditsUsed || 0,
      state: endpoint.state || 'HEALTHY',
      lastStateTransition: endpoint.lastStateTransition || Date.now(),
    };

    DmpemRouter.updateCircuitBreaker(stats, success);

    // Sync state back to endpoint
    endpoint.consecutiveFailures = stats.consecutiveFailures;
    endpoint.state = stats.state;
    endpoint.lastStateTransition = stats.lastStateTransition;
    endpoint.isUp = stats.state !== 'QUARANTINED';

    // Also update health monitor for cross-process visibility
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
      // critical (transactions) -> ValidationCloud first, then Alchemy, GetBlock, Helius LAST
      // Helius Free plan is limited to 10 req/s — saturates under load. Reserve it as last resort.
      return [
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'quicknode'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'getblock'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'analysis') {
      // analysis (heavy tx parsing + indexed lookups: getTokenLargestAccounts,
      // getSignaturesForAddress) -> ValidationCloud first, then QuickNode, Alchemy,
      // Helius last. GetBlock is EXCLUDED: its free plan rejects indexed methods
      // with `403 IndexNotAllowedOnFreePlan`, so it can never serve this tier and
      // would only add a guaranteed-failed attempt + log/RPC-error noise per signal.
      return [
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'quicknode'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'monitoring') {
      // monitoring (balances, slot) -> ValidationCloud first, then Alchemy, GetBlock, Helius last
      return [
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'quicknode'),
        ...this.endpoints.filter(e => e.type === 'alchemy'),
        ...this.endpoints.filter(e => e.type === 'getblock'),
        ...this.endpoints.filter(e => e.type === 'helius'),
      ];
    } else if (tier === 'parsing') {
      // parsing (getParsedTransaction, heavy CU) -> ValidationCloud + QuickNode ONLY.
      // Alchemy enforces a CU/s cap and Helius Free 429s under parsed-tx load, so
      // keep both out of this path and let lighter tiers handle them.
      return [
        ...this.endpoints.filter(e => e.type === 'validationcloud'),
        ...this.endpoints.filter(e => e.type === 'quicknode'),
      ];
    } else if (tier === 'helius_only') {
      return this.endpoints.filter(e => e.type === 'helius');
    }
    return this.endpoints;
  }

  /**
   * Select the best endpoint from an array of candidates using DMPEM routing.
   */
  private selectBestEndpoint(candidates: RpcEndpoint[]): RpcEndpoint {
    const statsList: ProviderStats[] = candidates.map(cand => ({
      name: cand.name,
      latencyMs: cand.latencyMs,
      failureRate: cand.failureRate,
      consecutiveFailures: cand.consecutiveFailures,
      budgetLimit: cand.budgetLimit,
      creditsUsed: cand.creditsUsed || 0,
      state: cand.state || 'HEALTHY',
      lastStateTransition: cand.lastStateTransition || Date.now(),
    }));

    const bestStats = DmpemRouter.selectDeterministic(statsList);
    if (bestStats) {
      const selected = candidates.find(c => c.name === bestStats.name);
      if (selected) return selected;
    }
    
    // Ultimate fallback if all are quarantined
    return candidates[0];
  }

  /**
   * Resolves the best Connection for the given tier, considering health, latency, and daily budget.
   */
  public async getConnection(tier: RpcTier): Promise<Connection> {
    const candidates = this.getCandidatesForTier(tier);

    if (candidates.length === 0) {
      return this.endpoints[0]?.connection || new Connection('https://api.mainnet-beta.solana.com');
    }

    // Fetch credits used for candidates to make budget calculation accurate
    const statsList: ProviderStats[] = [];
    for (const cand of candidates) {
      const used = await this.getCreditsUsed(cand.name);
      cand.creditsUsed = used; // sync locally
      statsList.push({
        name: cand.name,
        latencyMs: cand.latencyMs,
        failureRate: cand.failureRate,
        consecutiveFailures: cand.consecutiveFailures,
        budgetLimit: cand.budgetLimit,
        creditsUsed: used,
        state: cand.state || 'HEALTHY',
        lastStateTransition: cand.lastStateTransition || Date.now(),
      });
    }

    // Route using DMPEM Deterministic Router argmax(W)
    const bestStats = DmpemRouter.selectDeterministic(statsList);
    const selected = bestStats
      ? candidates.find(c => c.name === bestStats.name)!
      : this.selectBestEndpoint(candidates);

    logger.debug(`[RpcPoolManager] Routed tier '${tier}' -> ${selected.name} (${selected.type}) using DMPEM`);
    return selected.connection;
  }

  /**
   * Synchronous version — uses in-memory health only.
   */
  public getConnectionSync(tier: RpcTier): Connection {
    const candidates = this.getCandidatesForTier(tier);

    if (candidates.length === 0) {
      if (this.endpoints.length === 0) {
        throw new Error(`[RpcPoolManager] FATAL: No RPC endpoints available in pool for tier '${tier}'.`);
      }
      return this.endpoints[0].connection;
    }

    const statsList = candidates.map(cand => ({
      name: cand.name,
      latencyMs: cand.latencyMs,
      failureRate: cand.failureRate,
      consecutiveFailures: cand.consecutiveFailures,
      budgetLimit: cand.budgetLimit,
      creditsUsed: cand.creditsUsed || 0,
      state: cand.state || 'HEALTHY',
      lastStateTransition: cand.lastStateTransition || Date.now(),
    }));

    const bestStats = DmpemRouter.selectDeterministic(statsList);
    const selected = bestStats
      ? candidates.find(c => c.name === bestStats.name)!
      : this.selectBestEndpoint(candidates);

    return selected.connection;
  }

  /**
   * Helper to get a healthy Helius URL from the pool.
   */
  public getHeliusUrl(): string {
    const heliusEndpoints = this.endpoints.filter(e => e.type === 'helius' && e.state !== 'QUARANTINED');
    const pool = heliusEndpoints.length > 0 ? heliusEndpoints : this.endpoints.filter(e => e.type === 'helius');
    if (pool.length === 0) {
      return config.heliusRpcUrl;
    }
    const selected = pool[Math.floor(Math.random() * pool.length)];
    return selected.url;
  }

  /**
   * Per-tier RPC deadline (ms). Heavy getParsedTransaction tiers (analysis/
   * parsing) get more headroom than light balance/slot calls.
   */
  private tierTimeoutMs(tier: RpcTier): number {
    return (tier === 'analysis' || tier === 'parsing')
      ? config.rpcTimeoutAnalysisMs
      : config.rpcTimeoutMs;
  }

  /** Races a task against its tier deadline; times out with an abortable error. */
  private withTierTimeout<T>(promise: Promise<T>, tier: RpcTier): Promise<T> {
    const timeoutMs = this.tierTimeoutMs(tier);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timeout of ${timeoutMs}ms exceeded — operation aborted (tier '${tier}')`));
      }, timeoutMs);
      promise.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); }
      );
    });
  }

  /**
   * When every candidate endpoint is quarantined, wait out the cooldown once
   * instead of hammering dead endpoints (the per-attempt retry storm that burned
   * CPU and spammed quarantine logs). Bounded to the cooldown window.
   */
  private async backoffAllQuarantined(candidates: RpcEndpoint[]): Promise<void> {
    const now = Date.now();
    const earliestRelease = Math.min(
      ...candidates.map(e => (e.lastStateTransition || now) + this.QUARANTINE_COOLDOWN_MS)
    );
    const waitMs = Math.max(1000, Math.min(earliestRelease - now, this.QUARANTINE_COOLDOWN_MS));
    logger.warn(`[RpcPoolManager] all ${candidates.length} endpoints quarantined — backing off ${Math.round(waitMs / 1000)}s to avoid retry storm.`);
    await new Promise(r => setTimeout(r, waitMs));
  }

  /**
   * Executes a task with tier-based routing and automatic cross-endpoint failover.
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

    // Global backoff: if every candidate is already quarantined, wait out the
    // cooldown once instead of hammering dead endpoints (retry storm).
    if (candidates.length > 0 && candidates.every(e => e.state === 'QUARANTINED')) {
      await this.backoffAllQuarantined(candidates);
    }

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      let conn: Connection;
      const untried = candidates.filter(e => e.state !== 'QUARANTINED' && !triedEndpoints.has(e.name));
      
      if (untried.length > 0) {
        const selected = this.selectBestEndpoint(untried);
        conn = selected.connection;
        triedEndpoints.add(selected.name);
      } else {
        conn = await this.getConnection(tier);
      }

      const start = Date.now();
      try {
        const endpoint = this.endpoints.find(e => e.connection === conn);
        if (endpoint && this.limiters[endpoint.name]) {
          await this.limiters[endpoint.name].acquire(1);
        } else {
          await globalRpcBucket.acquire(1);
        }
        const result = await this.withTierTimeout(task(conn), tier);
        await this.recordResult(conn, true, Date.now() - start, creditsCostEstimate);
        return result;
      } catch (error: any) {
        lastError = error;
        const endpointName = this.endpoints.find(e => e.connection === conn)?.name || 'unknown';

        // Request-level failure: the endpoint answered correctly, the problem is
        // what we asked for (or what our client can parse). Do NOT count it as
        // an endpoint failure, do NOT quarantine, do NOT retry — surface it so
        // the caller can skip the item (see FomoWalletMonitor.isUnreadableSignatureError).
        if (isNonRetryableRpcError(error)) {
          await this.recordResult(conn, true, Date.now() - start, creditsCostEstimate);
          logger.debug(`[RpcPoolManager] Non-retryable request error on tier '${tier}' (${endpointName}): ${error.message}`);
          throw error;
        }

        await this.recordResult(conn, false, Date.now() - start, 0);

        // 429 circuit-breaker: quarantine this endpoint for 60s (Helius) or 30s (others)
        const isRateLimit = error.message?.includes('429') || error.message?.includes('Too Many Requests') || error.status === 429;
        
        // Report error to MongoDB (Telegram uses this for visibility)
        registerRpcError().catch(err => logger.error(`[RpcPoolManager] Failed to register RPC error: ${err.message}`));

        if (isRateLimit) {
          logger.warn(`[RpcPoolManager] 429 on ${endpointName} (tier '${tier}'). Quarantining via DMPEM.`);
          const ep = this.endpoints.find(e => e.connection === conn);
          if (ep) {
            // BUG-7 FIX: Only set quarantine state here. Recovery is handled
            // exclusively by the constructor's setInterval (60s cooldown loop)
            // to prevent competing setTimeout/setInterval race conditions.
            ep.state = 'QUARANTINED';
            ep.lastStateTransition = Date.now();
            ep.isUp = false;
          }
        } else if (error.message?.includes('fetch failed') || error.message?.includes('aborted')) {
          // Si es un error de red o timeout, también ponemos el endpoint en cuarentena para que descanse
          logger.warn(`[RpcPoolManager] Network error on ${endpointName} (tier '${tier}'). Quarantining via DMPEM.`);
          const ep = this.endpoints.find(e => e.connection === conn);
          if (ep) {
            ep.state = 'QUARANTINED';
            ep.lastStateTransition = Date.now();
            ep.isUp = false;
          }
        }

        logger.warn(`[RpcPoolManager] Attempt ${attempt + 1}/${maxRetries} failed on tier '${tier}' endpoint ${endpointName}: ${error.message}`);

        await new Promise(resolve => setTimeout(resolve, 300 + Math.random() * 200));
      }
    }

    logger.error(`[RpcPoolManager] All ${maxRetries} attempts exhausted for tier '${tier}'.`);
    throw lastError || new Error(`Failed execution on tier ${tier}`);
  }
}

/**
 * True when an RPC failure is caused by the REQUEST (or by our client library),
 * so no retry against any endpoint can ever succeed. Two shapes today:
 *
 *  1. Server-side: "Transaction version (1) is not supported by the requesting
 *     client. Please try the request again with the following configuration
 *     parameter: maxSupportedTransactionVersion: 1" — our version cap is below
 *     the transaction's version.
 *  2. Client-side (superstruct, thrown by @solana/web3.js while validating the
 *     RESPONSE): "At path: version -- Expected the value to satisfy a union of
 *     `literal | literal`, but received: 1" — the node returned a version the
 *     installed web3.js cannot deserialize (1.98.x only knows 0 | 'legacy').
 *
 * Both were being treated as endpoint failures: 3 attempts burned, the endpoint
 * quarantined, and the caller's cursor left behind — 4,300+ occurrences in one
 * log (2026-09-18) with every parsing endpoint cycling through quarantine.
 * Deliberately narrow: timeouts, 429s, network errors and "not indexed yet"
 * must keep returning false so they ARE retried.
 */
export function isNonRetryableRpcError(err: any): boolean {
  const msg = typeof err?.message === 'string' ? err.message : '';
  return (
    /Transaction version \(\d+\) is not supported/i.test(msg) ||
    /maxSupportedTransactionVersion/i.test(msg) ||
    /At path: version --/i.test(msg)
  );
}

export const RpcPoolManager = new RpcPoolManagerService();

