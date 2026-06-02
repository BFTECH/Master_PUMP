import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { HealthMonitor } from '../shared/HealthMonitor';
import { config } from '../shared/config';

export class ProviderManager {
  private static requestCounts: Record<'helius' | 'alchemy', number> = {
    helius: 0,
    alchemy: 0,
  };

  /**
   * Returns how many requests have been made to a provider
   */
  public static getRequestCount(provider: 'helius' | 'alchemy'): number {
    return this.requestCounts[provider];
  }

  /**
   * Executes a task with rotation between Helius and Alchemy.
   * Chooses the provider according to health metrics.
   * If a provider call fails, records failure, rotates to the alternate provider, and retries.
   */
  public static async executeWithRotation<T>(
    task: (provider: 'helius' | 'alchemy') => Promise<T>,
    options?: { maxRetries?: number; initialDelayMs?: number }
  ): Promise<T> {
    const maxRetries = options?.maxRetries ?? 3;
    const initialDelayMs = options?.initialDelayMs ?? 1000;
    
    let attempt = 0;
    let delay = initialDelayMs;
    
    // Choose start provider based on HealthMonitor best provider
    let currentProvider: 'helius' | 'alchemy' = HealthMonitor.getBestRpcProvider();

    // If selected provider isn't configured, check the other one.
    if (currentProvider === 'alchemy' && !config.alchemyRpcUrl) {
      currentProvider = 'helius';
    } else if (currentProvider === 'helius' && !config.heliusRpcUrl) {
      currentProvider = 'alchemy';
    }

    while (attempt < maxRetries) {
      this.requestCounts[currentProvider]++;
      HealthMonitor.persistRequestCounts(this.requestCounts).catch(err =>
        logger.warn('[ProviderManager] Failed to persist request counts to Redis:', err.message)
      );
      const start = Date.now();
      try {
        const result = await task(currentProvider);
        // Record success in health monitor (in case the task didn't do it)
        HealthMonitor.recordResult(currentProvider, true, Date.now() - start);
        return result;
      } catch (error: any) {
        attempt++;
        MetricsCollector.incrementError(`PROVIDER_ROTATION_${currentProvider.toUpperCase()}`);
        logger.warn(`[ProviderManager] Attempt ${attempt} failed on ${currentProvider}: ${error.message}`);
        
        // Record failure
        HealthMonitor.recordResult(currentProvider, false);

        if (attempt >= maxRetries) {
          logger.error(`[ProviderManager] All ${maxRetries} rotation attempts failed.`);
          throw error;
        }

        // Rotate provider
        if (currentProvider === 'helius' && config.alchemyRpcUrl) {
          currentProvider = 'alchemy';
        } else if (currentProvider === 'alchemy' && config.heliusRpcUrl) {
          currentProvider = 'helius';
        }

        // Exponential backoff + jitter
        const jitter = Math.random() * 200;
        await new Promise((resolve) => setTimeout(resolve, delay + jitter));
        delay *= 2;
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
