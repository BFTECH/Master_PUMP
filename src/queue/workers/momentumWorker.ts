import { Worker } from 'bullmq';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import { MomentumEngine } from '../../engines/momentum/MomentumEngine';
import { MetricsCollector } from '../../shared/metrics';
import { logger } from '../../shared/logger';

const momentumEngine = new MomentumEngine();

export const momentumWorker = new Worker(
  QUEUE_NAMES.MOMENTUM_SCORING,
  async (job) => {
    logger.debug(`[momentumWorker] Processing job ${job.id} - mint: ${job.data.mint}`);
    const start = Date.now();
    try {
      await momentumEngine.analyzeMomentum(job.data.mint);
      MetricsCollector.recordLatency(Date.now() - start);
    } catch (error: any) {
      MetricsCollector.recordLatency(Date.now() - start);
      logger.error(`[momentumWorker] Error in job ${job.id}:`, error.message);
      throw error;
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 5,
  }
);

logger.info('Initialized Momentum Scoring Worker.');
export async function closeMomentumWorker() {
  await momentumWorker.close();
}
