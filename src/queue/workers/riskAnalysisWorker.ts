import { Worker } from 'bullmq';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import { RiskEngine } from '../../engines/risk/RiskEngine';
import { logger } from '../../shared/logger';

const riskEngine = new RiskEngine();

export const riskAnalysisWorker = new Worker(
  QUEUE_NAMES.RISK_ANALYSIS,
  async (job) => {
    logger.debug(`[riskAnalysisWorker] Processing job ${job.id} - mint: ${job.data.mint}`);
    try {
      await riskEngine.analyzeToken(job.data.mint);
    } catch (error: any) {
      logger.error(`[riskAnalysisWorker] Error in job ${job.id}:`, error.message);
      throw error;
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 5,
  }
);

logger.info('Initialized Risk Analysis Worker.');
export async function closeRiskAnalysisWorker() {
  await riskAnalysisWorker.close();
}
