import { Worker } from 'bullmq';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import { TokenAnalyzer } from '../../engines/tokenAnalyzer/TokenAnalyzer';
import { MetricsCollector } from '../../engines/tokenAnalyzer/MetricsCollector';
import { logger } from '../../shared/logger';

const tokenAnalyzer = new TokenAnalyzer();

// Worker for NEW_TOKENS queue
export const newTokensWorker = new Worker(
  QUEUE_NAMES.NEW_TOKENS,
  async (job) => {
    logger.debug(`[newTokensWorker] Processing job ${job.id} - name: ${job.name}`);
    try {
      await tokenAnalyzer.handleNewToken(job.data);
    } catch (error: any) {
      logger.error(`[newTokensWorker] Error in job ${job.id}:`, error.message);
      throw error;
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 5,
  }
);

// Worker for TOKEN_TRADES queue
export const tokenTradesWorker = new Worker(
  QUEUE_NAMES.TOKEN_TRADES,
  async (job) => {
    logger.debug(`[tokenTradesWorker] Processing job ${job.id} - name: ${job.name}`);
    try {
      if (job.name === 'token-trade') {
        await MetricsCollector.handleTrade(job.data);
      } else if (job.name === 'migration') {
        // Handle migration (update status to watching or Raydium-equivalent)
        logger.info(`[tokenTradesWorker] Handling migration event for token ${job.data.mint}`);
        const Token = require('../../models/Token').default;
        await Token.findOneAndUpdate(
          { mint: job.data.mint },
          { status: 'graduated', graduatedAt: new Date() }
        );
      }
    } catch (error: any) {
      logger.error(`[tokenTradesWorker] Error in job ${job.id}:`, error.message);
      throw error;
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 5,
  }
);

logger.info('Initialized Token Analysis Workers.');
export async function closeTokenAnalysisWorkers() {
  await newTokensWorker.close();
  await tokenTradesWorker.close();
}
