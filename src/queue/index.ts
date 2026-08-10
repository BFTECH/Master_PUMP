import { connectDB } from '../utils/db';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { QueueManager } from './QueueManager';
import { startMemoryMonitoring } from '../shared/memMonitor';

// ─── PROCESS-LEVEL CRASH GUARDS ──────────────────────────────────────────────
process.on('unhandledRejection', (reason: any) => {
  logger.error('[WORKERS] Unhandled Promise Rejection:', reason?.message || reason);
});
process.on('uncaughtException', (error: Error) => {
  logger.error('[WORKERS] Uncaught Exception:', error.message, error.stack);
  setTimeout(() => process.exit(1), 1000);
});
// ─────────────────────────────────────────────────────────────────────────────

import { closeAlertWorker } from './workers/alertWorker';
import { closeWalletProfileUpdateWorker } from './workers/walletProfileUpdateWorker';
import { AutoProfiler } from '../engines/smartMoney/AutoProfiler';

async function startWorkers() {
  startMemoryMonitoring('pulse-workers');
  logger.info('Starting SolSwap Pulse AI Workers process...');

  // Connect to DB
  await connectDB();

  // Start metrics reporting
  MetricsCollector.startReporting(60000);

  // ─── Crons moved to pulse-crons process for OOM resilience ────────────────
  // ROI tracker, Market Regime, Analytics, Daily Winners, Observability
  // now run in src/crons/index.ts as a separate PM2 process.

  // P4: Start Smart Wallet auto-profiler cron (kept in workers — lightweight)
  AutoProfiler.start();

  // Legacy token reanalysis polling and stale token cleanup has been removed
  // in favor of the new Event-Driven Convergence Detector.

  logger.info('Pulse Workers initialized. Ready to process queues.');

  // Handle graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}. Shutting down workers...`);
    const forceExitTimeout = setTimeout(() => {
      logger.error('[WORKERS] Forced exit after 15s shutdown timeout');
      process.exit(1);
    }, 15000);

    try {
      await closeAlertWorker();
      await closeWalletProfileUpdateWorker();
      logger.info('All worker connections closed successfully.');
    } catch (err: any) {
      logger.error('Error closing workers during shutdown:', err.message);
    }

    MetricsCollector.stopReporting();
    AutoProfiler.stop();
    await QueueManager.closeAll();
    clearTimeout(forceExitTimeout);
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startWorkers().catch((error) => {
  logger.error('Failed to start workers process:', error);
  process.exit(1);
});
