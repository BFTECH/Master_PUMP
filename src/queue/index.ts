import { connectDB } from '../utils/db';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { QueueManager } from './QueueManager';

async function startWorkers() {
  logger.info('Starting SolSwap Pulse AI Workers process...');

  // Connect to DB
  await connectDB();

  // Start metrics reporting
  MetricsCollector.startReporting(60000);

  logger.info('Pulse Workers initialized. Ready to process queues.');

  // Handle graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}. Shutting down workers...`);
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
