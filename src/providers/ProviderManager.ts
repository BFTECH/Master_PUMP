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

  /**
   * Returns how many requests have been made to a provider
   */
  public static getRequestCount(provider: ProviderType): number {
    return this.requestCounts[provider];
  }

  /**
   * Executes a task with rotation between Alchemy, Validation Cloud and Helius.
   * Prioritizes free/cheap providers (Alchemy, Validation Cloud) first and uses Helius as fallback.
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

    while (attempt < maxRetries) {
      this.requestCounts[currentProvider]++;
      HealthMonitor.persistRequestCounts(this.requestCounts as any).catch(err =>
        logger.warn('[ProviderManager] Failed to persist request counts to Redis:', err.message)
      );
      const start = Date.now();
      try {
        const result = await task(currentProvider);
        HealthMonitor.recordResult(currentProvider as any, true, Date.now() - start);
        return result;
      } catch (error: any) {
        attempt++;
        MetricsCollector.incrementError(`PROVIDER_ROTATION_${currentProvider.toUpperCase()}`);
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
        logger.warn(`[${moduleName}] Attempt ${attempts} failed: ${error.message}`);

        if (attempts >= maxRetries) {
          logger.error(`[${moduleName}] All ${maxRetries} attempts failed.`);
          throw error;
        }

        // Wait with exponential backoff + jitter
        const jitter = Math.random() * 200;
        await new Promise((resolve) => setTimeout(resolve, delay + jitter));
        delay *= 2; // exponential backoff
      }
    }

    throw new Error(`[${moduleName}] Exceeded maximum retry attempts.`);
  }
}
