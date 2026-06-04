import { Worker } from 'bullmq';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import { RiskEngine } from '../../engines/risk/RiskEngine';
import { MetricsCollector } from '../../shared/metrics';
import { logger } from '../../shared/logger';
import Token from '../../models/Token';

const riskEngine = new RiskEngine();

export const riskAnalysisWorker = new Worker(
  QUEUE_NAMES.RISK_ANALYSIS,
  async (job) => {
    logger.debug(`[riskAnalysisWorker] Processing job ${job.id} - mint: ${job.data.mint}`);
    const start = Date.now();
    try {
      const ageMs = Date.now() - job.timestamp;
      if (ageMs > 120000) { // 2 minutes
        const token = await Token.findOne({ mint: job.data.mint }, { lastUpdatedAt: 1 }).lean();
        if (token && token.lastUpdatedAt && token.lastUpdatedAt.getTime() > job.timestamp) {
          logger.info(`[riskAnalysisWorker] Skipping stale job ${job.id} for mint ${job.data.mint} (age: ${(ageMs / 1000).toFixed(1)}s, already analyzed at ${token.lastUpdatedAt.toISOString()})`);
          return;
        }
      }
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
    concurrency: 15,
    lockDuration: 90000, // 90 seconds to prevent lock false-positives
  }
);

logger.info('Initialized Risk Analysis Worker.');
export async function closeRiskAnalysisWorker() {
  await riskAnalysisWorker.close();
}
