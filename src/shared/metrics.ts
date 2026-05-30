import { logger } from './logger';
import { QueueManager } from '../queue/QueueManager';

export class MetricsCollector {
  private static eventsProcessed = 0;
  private static pipelineLatencies: number[] = [];
  private static intervalId: NodeJS.Timeout | null = null;

  public static incrementEvents() {
    this.eventsProcessed++;
  }

  public static async incrementTokensAnalyzed() {
    try {
      const redis = QueueManager.getRedisConnection();
      await redis.incr('pulse:metrics:tokens_analyzed');
    } catch (e: any) {
      logger.error('[METRICS] Redis error in incrementTokensAnalyzed:', e.message);
    }
  }


  public static async incrementTokensDiscarded() {
    try {
      const redis = QueueManager.getRedisConnection();
      await redis.incr('pulse:metrics:tokens_discarded');
    } catch (e: any) {
      logger.error('[METRICS] Redis error in incrementTokensDiscarded:', e.message);
    }
  }

  public static recordLatency(ms: number) {
    this.pipelineLatencies.push(ms);
    if (this.pipelineLatencies.length > 100) {
      this.pipelineLatencies.shift();
    }
  }

  public static incrementError(moduleName: string) {
    QueueManager.getRedisConnection().hincrby('pulse:metrics:errors', moduleName, 1).catch(e => logger.error('[METRICS] Redis error:', e.message));
  }

  public static startReporting(intervalMs = 60000) {
    if (this.intervalId) return;

    this.intervalId = setInterval(async () => {
      await this.report();
    }, intervalMs);
  }

  public static stopReporting() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private static async report() {
    const avgLatency = this.pipelineLatencies.length > 0
      ? this.pipelineLatencies.reduce((a, b) => a + b, 0) / this.pipelineLatencies.length
      : 0;

    const redis = QueueManager.getRedisConnection();
    const tokensAnalyzed = await redis.get('pulse:metrics:tokens_analyzed').catch(() => '0');
    const tokensDiscarded = await redis.get('pulse:metrics:tokens_discarded').catch(() => '0');
    const errorsByModule = await redis.hgetall('pulse:metrics:errors').catch(() => ({}));

    logger.info('--- SYSTEM METRICS DUMP ---', {
      eventsProcessedPerMin: this.eventsProcessed,
      tokensAnalyzed: parseInt(tokensAnalyzed || '0', 10),
      tokensDiscarded: parseInt(tokensDiscarded || '0', 10),
      avgPipelineLatencyMs: avgLatency.toFixed(2),
      errorsByModule
    });

    this.eventsProcessed = 0;
  }

  public static async getSnapshot() {
    const avgLatency = this.pipelineLatencies.length > 0
      ? this.pipelineLatencies.reduce((a, b) => a + b, 0) / this.pipelineLatencies.length
      : 0;

    const redis = QueueManager.getRedisConnection();
    const tokensAnalyzed = await redis.get('pulse:metrics:tokens_analyzed').catch(() => '0');
    const tokensDiscarded = await redis.get('pulse:metrics:tokens_discarded').catch(() => '0');
    const errorsByModule = await redis.hgetall('pulse:metrics:errors').catch(() => ({}));

    // Convert object values to numbers
    const formattedErrors: Record<string, number> = {};
    for (const [key, val] of Object.entries(errorsByModule)) {
      formattedErrors[key] = parseInt(val as string, 10);
    }

    return {
      tokensAnalyzed: parseInt(tokensAnalyzed || '0', 10),
      tokensDiscarded: parseInt(tokensDiscarded || '0', 10),
      avgPipelineLatencyMs: avgLatency,
      errorsByModule: formattedErrors
    };
  }
}
