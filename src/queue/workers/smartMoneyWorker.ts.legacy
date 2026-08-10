import { Worker } from 'bullmq';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import { SmartMoneyEngine } from '../../engines/smartMoney/SmartMoneyEngine';
import { MetricsCollector } from '../../shared/metrics';
import { logger } from '../../shared/logger';

const smartMoneyEngine = new SmartMoneyEngine();

export const smartMoneyWorker = new Worker(
  QUEUE_NAMES.ACCOUNT_TRADES,
  async (job) => {
    logger.debug(`[smartMoneyWorker] Processing job ${job.id} - wallet: ${job.data.wallet}`);
    const start = Date.now();
    try {
      await smartMoneyEngine.handleSmartWalletTrade(job.data);
      MetricsCollector.recordLatency(Date.now() - start);
    } catch (error: any) {
      MetricsCollector.recordLatency(Date.now() - start);
      logger.error(`[smartMoneyWorker] Error in job ${job.id}:`, error.message);
      throw error;
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 5,
  }
);

logger.info('Initialized Smart Money Worker.');
export async function closeSmartMoneyWorker() {
  await smartMoneyWorker.close();
}
