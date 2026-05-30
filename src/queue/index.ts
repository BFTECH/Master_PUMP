import { connectDB } from '../utils/db';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { QueueManager } from './QueueManager';

import { closeTokenAnalysisWorkers } from './workers/tokenAnalysisWorker';
import { closeSmartMoneyWorker } from './workers/smartMoneyWorker';
import { closeRiskAnalysisWorker } from './workers/riskAnalysisWorker';
import { closeAlphaScoreWorker } from './workers/alphaScoreWorker';
import { closeAlertWorker } from './workers/alertWorker';
import { roiTrackerCron } from '../workers/RoiTrackerCron';

async function startWorkers() {
  logger.info('Starting SolSwap Pulse AI Workers process...');

  // Connect to DB
  await connectDB();

  // Start metrics reporting
  MetricsCollector.startReporting(60000);

  // Start ROI tracking cron
  roiTrackerCron.start();

  logger.info('Pulse Workers initialized. Ready to process queues.');

  // Handle graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}. Shutting down workers...`);
    
    try {
      await closeTokenAnalysisWorkers();
      await closeSmartMoneyWorker();
      await closeRiskAnalysisWorker();
      await closeAlphaScoreWorker();
      await closeAlertWorker();
      logger.info('All worker connections closed successfully.');
    } catch (err: any) {
      logger.error('Error closing workers during shutdown:', err.message);
    }

    MetricsCollector.stopReporting();
    await QueueManager.closeAll();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startWorkers().catch((error) => {
  logger.error('Failed to start workers process:', error);
  process.exit(1);
});
