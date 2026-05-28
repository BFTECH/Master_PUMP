import { Worker } from 'bullmq';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import { AlphaScoreEngine } from '../../engines/alpha/AlphaScoreEngine';
import { logger } from '../../shared/logger';

const alphaScoreEngine = new AlphaScoreEngine();

export const alphaScoreWorker = new Worker(
  QUEUE_NAMES.ALPHA_SCORING,
  async (job) => {
    logger.debug(`[alphaScoreWorker] Processing job ${job.id} - mint: ${job.data.mint}`);
    try {
      await alphaScoreEngine.calculateScore(job.data.mint);
    } catch (error: any) {
      logger.error(`[alphaScoreWorker] Error in job ${job.id}:`, error.message);
      throw error;
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 5,
  }
);

logger.info('Initialized Alpha Scoring Worker.');
export async function closeAlphaScoreWorker() {
  await alphaScoreWorker.close();
}
