import { logger } from '../shared/logger';
import { HeliusProvider } from './HeliusProvider';
import { AlchemyProvider } from './AlchemyProvider';
import { ValidationCloudProvider } from './ValidationCloudProvider';

export type ProviderName = 'helius' | 'alchemy' | 'validationcloud';

interface ProviderStats {
  requests: number;
  errors: number;
  cooldownUntil: number;
  latencyMs: number[];
  isActive: boolean;
}

export class RPCBudgetGuardService {
  private stats: Record<ProviderName, ProviderStats> = {
    helius: { requests: 0, errors: 0, cooldownUntil: 0, latencyMs: [], isActive: true },
    alchemy: { requests: 0, errors: 0, cooldownUntil: 0, latencyMs: [], isActive: true },
    validationcloud: { requests: 0, errors: 0, cooldownUntil: 0, latencyMs: [], isActive: true },
  };

  // Order of preference (cheapest/fastest first)
  private readonly PROVIDER_ORDER: ProviderName[] = ['validationcloud', 'alchemy', 'helius'];
  
  // Hard limit for Helius Free Tier (10 req/s max, we aim for < 5)
  private activeRequests = 0;
  private readonly MAX_CONCURRENCY = 5;

  /**
   * Executes an RPC callback with strict budget guarding, fallback, and no infinite retries.
   * Returns 'DEFERRED' if all providers are exhausted or rate-limited.
   */
  public async execute<T>(callback: (provider: ProviderName) => Promise<T>): Promise<T | 'DEFERRED'> {
    if (this.activeRequests >= this.MAX_CONCURRENCY) {
      logger.warn('[RPC_GUARD] Max concurrency reached. Deferring validation.');
      return 'DEFERRED';
    }

    this.activeRequests++;
    try {
      for (const provider of this.PROVIDER_ORDER) {
        if (!this.isProviderAvailable(provider)) continue;

        const start = Date.now();
        try {
          const result = await callback(provider);
          
          const latency = Date.now() - start;
          this.recordSuccess(provider, latency);
          
          return result;
        } catch (err: any) {
          const status = err.response?.status || err.status;
          const msg = err.message || '';
          
          logger.warn(`[RPC_GUARD] Provider ${provider} failed (${status || msg}). Falling back...`);
          
          // 429 Rate Limit or Quota Exceeded -> Cooldown for 60s
          if (status === 429 || msg.includes('429') || msg.includes('quota')) {
            this.recordRateLimit(provider);
          } else {
            this.recordError(provider);
          }
        }
      }

      logger.error('[RPC_GUARD] All RPC providers exhausted or on cooldown. Deferring.');
      return 'DEFERRED';
    } finally {
      this.activeRequests--;
    }
  }

  private isProviderAvailable(provider: ProviderName): boolean {
    const stat = this.stats[provider];
    if (!stat.isActive) return false;
    if (Date.now() < stat.cooldownUntil) return false;
    return true;
  }

  private recordSuccess(provider: ProviderName, latency: number) {
    const stat = this.stats[provider];
    stat.requests++;
    stat.latencyMs.push(latency);
    if (stat.latencyMs.length > 50) stat.latencyMs.shift();
    // Reset errors on success
    stat.errors = 0;
  }

  private recordRateLimit(provider: ProviderName) {
    const stat = this.stats[provider];
    // Strict 60s cooldown for 429s on Free Tiers
    stat.cooldownUntil = Date.now() + 60000; 
  }

  private recordError(provider: ProviderName) {
    const stat = this.stats[provider];
    stat.errors++;
    if (stat.errors >= 3) {
      // 3 consecutive non-429 errors -> short cooldown
      stat.cooldownUntil = Date.now() + 15000;
      stat.errors = 0; 
    }
  }
}

export const RPCBudgetGuard = new RPCBudgetGuardService();
