import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';

export class ProviderManager {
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
