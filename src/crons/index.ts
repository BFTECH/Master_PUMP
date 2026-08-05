import { connectDB } from '../utils/db';
import { logger } from '../shared/logger';
import { startMemoryMonitoring } from '../shared/memMonitor';

// ─── PROCESS-LEVEL CRASH GUARDS ──────────────────────────────────────────────
process.on('unhandledRejection', (reason: any) => {
  logger.error('[CRONS] Unhandled Promise Rejection:', reason?.message || reason);
});
process.on('uncaughtException', (error: Error) => {
  logger.error('[CRONS] Uncaught Exception:', error.message, error.stack);
  setTimeout(() => process.exit(1), 1000);
});
// ─────────────────────────────────────────────────────────────────────────────

import { roiTrackerCron } from '../workers/RoiTrackerCron';
import { marketRegimeCron } from '../workers/MarketRegimeCron';
import { observabilityCron } from '../workers/ObservabilityCron';
import { analyticsCron } from '../workers/AnalyticsCron';
import { dailyWinnersCron } from '../workers/DailyWinnersCron';

async function startCrons() {
  startMemoryMonitoring('pulse-crons');
  logger.info('Starting Pulse CRONS process (reports & tracking only)...');

  // Connect to DB
  await connectDB();

  // Start ROI tracking cron (every 15 min)
  roiTrackerCron.start();

  // Start Market Regime tracking cron (every 2 min)
  marketRegimeCron.start();

  // Start Quant Analytics cron (daily at midnight)
  analyticsCron.start();

  // Start Daily Winners Report cron (daily at 10:00 UTC)
  dailyWinnersCron.start();

  // Start Observability Dashboard cron (DISABLED — noop)
  observabilityCron.start();

  logger.info('Pulse CRONS initialized. All report & tracking crons active.');

  // Keep process alive (crons run on node-cron timers)
  process.on('SIGTERM', () => {
    logger.info('[CRONS] Received SIGTERM. Exiting gracefully.');
    process.exit(0);
  });
  process.on('SIGINT', () => {
    logger.info('[CRONS] Received SIGINT. Exiting gracefully.');
    process.exit(0);
  });
}

startCrons().catch((error) => {
  logger.error('[CRONS] Failed to start crons process:', error);
  process.exit(1);
});
