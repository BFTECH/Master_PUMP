import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { HealthMonitor } from '../shared/HealthMonitor';
import { config } from '../shared/config';

export type ProviderType = 'helius' | 'alchemy' | 'validationcloud' | 'getblock';

export class ProviderManager {
  private static requestCounts: Record<ProviderType, number> = {
    helius: 0,
    alchemy: 0,
    validationcloud: 0,
    getblock: 0,
  };

  private static providerCooldowns: Record<ProviderType, number> = {
    helius: 0,
    alchemy: 0,
    validationcloud: 0,
    getblock: 0,
  };

  /**
   * Check if a provider supports batch transactions
   */
  public static supportsBatch(provider: ProviderType | string): boolean {
    if (provider === 'helius' || provider === 'alchemy') {
      return false;
    }
    return true;
  }

  /**
   * Returns how many requests have been made to a provider
   */
  public static getRequestCount(provider: ProviderType): number {
    return this.requestCounts[provider];
  }

  /**
   * Executes a task with rotation between Alchemy, Validation Cloud and Helius.
   * Prioritizes high-capacity providers (ValidationCloud, Alchemy) first and uses Helius as last resort.
   * Helius Free plan is limited to 10 req/s — on 429 it enters a 60s cooldown to avoid cascading failures.
   */
  public static async executeWithRotation<T>(
    task: (provider: ProviderType) => Promise<T>,
    options?: { maxRetries?: number; initialDelayMs?: number }
  ): Promise<T> {
    const maxRetries = options?.maxRetries ?? 3;
    const initialDelayMs = options?.initialDelayMs ?? 1000;
    
    let attempt = 0;
    let delay = initialDelayMs;
    
    // Choose start provider based on preference (ValidationCloud first — healthy and low latency, then Alchemy, GetBlock, Helius last to save credits)
    const rotationOrder: ProviderType[] = [];
    if (config.validationCloudRpcUrl) rotationOrder.push('validationcloud');
    if (config.alchemyRpcUrl) rotationOrder.push('alchemy');
    if (config.getblockRpcUrl) rotationOrder.push('getblock');
    if (config.heliusRpcUrls.length > 0) rotationOrder.push('helius');

    if (rotationOrder.length === 0) {
      throw new Error('[ProviderManager] No RPC providers configured.');
    }

    let currentIndex = 0;
    let currentProvider = rotationOrder[currentIndex];
    let skippedInRow = 0;
 
    while (attempt < maxRetries) {
      // Check if provider is on 429 cooldown
      const cooldownUntil = ProviderManager.providerCooldowns[currentProvider] || 0;
      if (Date.now() < cooldownUntil && skippedInRow < rotationOrder.length) {
        logger.debug(`[ProviderManager] Skipping ${currentProvider} because it is on 429 cooldown`);
        currentIndex = (currentIndex + 1) % rotationOrder.length;
        currentProvider = rotationOrder[currentIndex];
        skippedInRow++;
        continue;
      }
      skippedInRow = 0; // reset

      this.requestCounts[currentProvider]++;
      HealthMonitor.incrementRequestCount(currentProvider as any).catch(err =>
        logger.warn('[ProviderManager] Failed to increment request counts in Redis:', err.message)
      );
      const start = Date.now();
      try {
        const result = await task(currentProvider);
        HealthMonitor.recordResult(currentProvider as any, true, Date.now() - start);
        return result;
      } catch (error: any) {
        attempt++;
        MetricsCollector.incrementError(`PROVIDER_ROTATION_${currentProvider.toUpperCase()}`);
        
        // Handle 429 Rate Limits — Helius Free plan gets 60s cooldown, others 30s
        const isRateLimit = error.message?.includes('429') || error.message?.includes('rate limit') || error.status === 429;
        if (isRateLimit) {
          const cooldownMs = currentProvider === 'helius' ? 60000 : 30000;
          logger.warn(`[ProviderManager] 429 Rate Limit on ${currentProvider}. Setting ${cooldownMs / 1000}s cooldown.`);
          ProviderManager.providerCooldowns[currentProvider] = Date.now() + cooldownMs;
        }

        logger.warn(`[ProviderManager] Attempt ${attempt} failed on ${currentProvider}: ${error.message}`);
        
        HealthMonitor.recordResult(currentProvider as any, false);
 
        if (attempt >= maxRetries) {
          logger.error(`[ProviderManager] All ${maxRetries} rotation attempts failed.`);
          throw error;
        }
 
        // Rotate provider
        currentIndex = (currentIndex + 1) % rotationOrder.length;
        currentProvider = rotationOrder[currentIndex];
 
        // Exponential backoff + jitter
        const jitter = Math.random() * 200;
        await new Promise((resolve) => setTimeout(resolve, delay + jitter));
        delay = Math.min(2000, delay * 2); // Cap backoff delay at 2s
      }
    }

    throw new Error('[ProviderManager] Exceeded maximum retry attempts with rotation.');
  }

  /**
   * Executes a task with automatic retries and exponential backoff.
   */
  public static async executeWithRetry<T>(
    task: () => Promise<T>,
    maxRetries = 3,
    initialDelayMs = 1000,
    moduleName = 'PROVIDER'
  ): Promise<T> {
    let attempts = 0;
    let delay = initialDelayMs;

    while (attempts < maxRetries) {
      try {
        return await task();
      } catch (error: any) {
        attempts++;
        MetricsCollector.incrementError(moduleName);
        
        // Handle 429 Rate Limits by increasing delay
        const isRateLimit = error.message?.includes('429') || error.message?.includes('rate limit') || error.status === 429;
        let rateLimitDelay = 0;
        if (isRateLimit) {
          logger.warn(`[${moduleName}] Hitting 429 Rate Limit. Increasing backoff delay.`);
          rateLimitDelay = 4000; // Extra 4s wait on rate limits
        }

        logger.warn(`[${moduleName}] Attempt ${attempts} failed: ${error.message}`);
 
        if (attempts >= maxRetries) {
          logger.error(`[${moduleName}] All ${maxRetries} attempts failed.`);
          throw error;
        }
 
        // Wait with exponential backoff + jitter
        const jitter = Math.random() * 200;
        await new Promise((resolve) => setTimeout(resolve, delay + rateLimitDelay + jitter));
        delay *= 2; // exponential backoff
      }
    }

    throw new Error(`[${moduleName}] Exceeded maximum retry attempts.`);
  }
}
