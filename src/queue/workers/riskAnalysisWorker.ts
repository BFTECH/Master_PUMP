import { Worker } from 'bullmq';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import { RiskEngine } from '../../engines/risk/RiskEngine';
import { MetricsCollector } from '../../shared/metrics';
import { logger } from '../../shared/logger';

const riskEngine = new RiskEngine();

export const riskAnalysisWorker = new Worker(
  QUEUE_NAMES.RISK_ANALYSIS,
  async (job) => {
    logger.debug(`[riskAnalysisWorker] Processing job ${job.id} - mint: ${job.data.mint}`);
    const start = Date.now();
    try {
      await riskEngine.analyzeToken(job.data.mint);
      MetricsCollector.recordLatency(Date.now() - start);
    } catch (error: any) {
      MetricsCollector.recordLatency(Date.now() - start);
      logger.error(`[riskAnalysisWorker] Error in job ${job.id}:`, error.message);
      throw error;
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 15,  // P3: increased from 5 to drain backlog faster
  }
);

logger.info('Initialized Risk Analysis Worker.');
export async function closeRiskAnalysisWorker() {
  await riskAnalysisWorker.close();
}
