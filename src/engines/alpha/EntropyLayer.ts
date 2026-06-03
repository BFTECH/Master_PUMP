import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

export class EntropyLayer {
  private static readonly REDIS_PREFIX = 'pulse:entropy:stats:';

  /**
   * Updates rolling stats using Welford's algorithm and returns the surprise value.
   * @param featureName Name of the feature (e.g. buyVelocity)
   * @param value The observed value of the feature
   * @param windowSize The rolling window size (e.g. 500)
   * @returns The surprise value (|value - mean| / (stdDev + epsilon))
   */
  public static async updateAndGetSurprise(
    featureName: string,
    value: number,
    windowSize: number
  ): Promise<number> {
    try {
      const redis = QueueManager.getRedisConnection();
      const key = `${this.REDIS_PREFIX}${featureName}`;
      
      const dataStr = await redis.get(key);
      let count = 0;
      let mean = 0;
      let m2 = 0;

      if (dataStr) {
        try {
          const parsed = JSON.parse(dataStr);
          count = typeof parsed.count === 'number' ? parsed.count : 0;
          mean = typeof parsed.mean === 'number' ? parsed.mean : 0;
          m2 = typeof parsed.m2 === 'number' ? parsed.m2 : 0;
        } catch (e) {
          logger.warn(`[ENTROPY_LAYER] Failed to parse Redis data for ${featureName}, resetting stats. Error: ${(e as Error).message}`);
        }
      }

      // Apply rolling window scaling if count exceeds/equals windowSize
      if (count >= windowSize && count > 0) {
        const scale = (windowSize - 1) / count;
        count = windowSize - 1;
        m2 = m2 * scale;
      }

      // Welford's algorithm update
      count += 1;
      const delta = value - mean;
      mean += delta / count;
      const delta2 = value - mean;
      m2 += delta * delta2;

      // Calculate variance and standard deviation
      const variance = count > 1 ? m2 / count : 0;
      const stdDev = Math.sqrt(variance);

      // Save updated stats to Redis
      await redis.set(key, JSON.stringify({ count, mean, m2 }));

      // Calculate surprise. Warm up period of 10 observations to avoid noise.
      if (count < 10) {
        return 0;
      }

      // Epsilon to avoid divide by zero or extreme sensitivity on tiny variance
      const epsilon = 0.01;
      const surprise = Math.abs(value - mean) / (stdDev + epsilon);

      return surprise;
    } catch (error: any) {
      logger.error(`[ENTROPY_LAYER] Error updating stats for ${featureName}:`, error.message);
      return 0;
    }
  }
}
