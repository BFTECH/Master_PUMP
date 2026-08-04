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

import { closeTokenAnalysisWorkers } from './workers/tokenAnalysisWorker';
import { closeSmartMoneyWorker } from './workers/smartMoneyWorker';
import { closeRiskAnalysisWorker } from './workers/riskAnalysisWorker';
import { closeAlphaScoreWorker } from './workers/alphaScoreWorker';
import { closeMomentumWorker } from './workers/momentumWorker';
import { closeAlertWorker } from './workers/alertWorker';
import { closeWalletProfileUpdateWorker } from './workers/walletProfileUpdateWorker';
import { roiTrackerCron } from '../workers/RoiTrackerCron';
import { marketRegimeCron } from '../workers/MarketRegimeCron';
import { observabilityCron } from '../workers/ObservabilityCron';
import { analyticsCron } from '../workers/AnalyticsCron';
import { dailyWinnersCron } from '../workers/DailyWinnersCron';
import Token from '../models/Token';
import { PollingScheduler } from '../engines/pollingScheduler/PollingScheduler';
import { AutoProfiler } from '../engines/smartMoney/AutoProfiler';

async function startWorkers() {
  startMemoryMonitoring('pulse-workers');
  logger.info('Starting SolSwap Pulse AI Workers process...');

  // Connect to DB
  await connectDB();

  // Start metrics reporting
  MetricsCollector.startReporting(60000);

  // Start ROI tracking cron
  roiTrackerCron.start();

  // Start Market Regime tracking cron
  marketRegimeCron.start();

  // Start Heartbeat tracking cron (DISABLED per user request)
  // heartbeatCron.start();

  // Start Quant Analytics cron (daily report)
  analyticsCron.start();

  // Start Daily Winners Report cron (10:00 UTC)
  dailyWinnersCron.start();

  // P4: Start Smart Wallet auto-profiler cron
  AutoProfiler.start();

  // Start Observability Dashboard cron (hourly)
  observabilityCron.start();

  // Load recent active tokens and reschedule their reanalysis timers to survive process restarts
  try {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const activeTokens = await Token.find({
      status: { $in: ['candidate', 'promising', 'high_conviction_candidate'] },
      firstSeenAt: { $gte: twoHoursAgo }
    });
    if (activeTokens.length > 0) {
      logger.info(`[WORKERS_STARTUP] Rescheduling reanalysis for ${activeTokens.length} active tokens found in DB.`);
      for (const t of activeTokens) {
        PollingScheduler.scheduleReanalysis(t.mint, t.alphaScore, t.status);
      }
    }
  } catch (err: any) {
    logger.error('[WORKERS_STARTUP] Error rescheduling active tokens on startup:', err.message);
  }

  logger.info('Pulse Workers initialized. Ready to process queues.');

  // Handle graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}. Shutting down workers...`);
    const forceExitTimeout = setTimeout(() => {
      logger.error('[WORKERS] Forced exit after 15s shutdown timeout');
      process.exit(1);
    }, 15000);

    try {
      await closeTokenAnalysisWorkers();
      await closeSmartMoneyWorker();
      await closeRiskAnalysisWorker();
      await closeAlphaScoreWorker();
      await closeMomentumWorker();
      await closeAlertWorker();
      await closeWalletProfileUpdateWorker();
      logger.info('All worker connections closed successfully.');
    } catch (err: any) {
      logger.error('Error closing workers during shutdown:', err.message);
    }

    MetricsCollector.stopReporting();
    AutoProfiler.stop();
    PollingScheduler.cancelAll();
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
