import { connectDB } from '../utils/db';
import { logger } from '../shared/logger';
import { startMemoryMonitoring } from '../shared/memMonitor';
import { config } from '../shared/config';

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
import { observabilityCron } from '../workers/ObservabilityCron';
import { analyticsCron } from '../workers/AnalyticsCron';
import { dailyWinnersCron } from '../workers/DailyWinnersCron';
import { bondingCurveTrackerCron } from '../workers/BondingCurveTrackerCron';
import { smartWalletPerformanceTrackerCron } from '../engines/smartMoney/SmartWalletPerformanceTracker';
import { dailyGuideCron } from '../workers/DailyGuideCron';
import { scraperHealthCron } from '../workers/ScraperHealthCron';
import { resolverApiHealthCron } from '../workers/ResolverApiHealthCron';
import { latencyReportCron } from '../workers/LatencyReportCron';
import { fomoRoiTrackerCron } from '../workers/FomoRoiTrackerCron';
import { dailySignalTipCron } from '../workers/DailySignalTipCron';
import { dailyClassReportCron } from '../workers/DailyClassReportCron';
import { weeklyClassReportCron } from '../workers/WeeklyClassReportCron';
import { dailyTopTraderCron } from '../workers/DailyTopTraderCron';
import { topTradersAutoCalibrationCron } from '../workers/TopTradersAutoCalibrationCron';
import { fomoIdentitySyncCron } from '../workers/FomoIdentitySyncCron';
import { subscriptionLifecycleCron } from '../workers/SubscriptionLifecycleCron';

async function startCrons() {
  startMemoryMonitoring('pulse-crons');
  logger.info('Starting Pulse CRONS process (reports & tracking only)...');

  // Connect to DB
  await connectDB();

  // Start ROI tracking cron (every 15 min)
  roiTrackerCron.start();


  // Start Quant Analytics cron (daily at midnight)
  analyticsCron.start();

  // Start Daily Winners Report cron (daily at 10:00 UTC)
  dailyWinnersCron.start();

  // Start Observability Dashboard cron (DISABLED — noop)
  observabilityCron.start();

  // Start Bonding Curve Tracker cron — captures curveProgress from Solana Tracker API
  // Requires SOLANA_TRACKER_API_KEY in .env. Silently disables if not set.
  bondingCurveTrackerCron.start();

  // Start Smart Wallet Performance Tracker cron (every 30 min)
  smartWalletPerformanceTrackerCron.start();

  // Start FOMO Identity → SmartWallet sync cron (every 30 min) so newly
  // resolved identities get SmartWallet docs and can qualify for top lists.
  fomoIdentitySyncCron.start();

  // Start Top Traders Hourly Auto-Calibration Cron (runs every hour, strict >= 4 wins, 100% WR)
  topTradersAutoCalibrationCron.start();

  // Start Daily Signal Guide cron (once per day at 12:00 UTC)
  dailyGuideCron.start();

  // Start Daily Signal Tip cron (daily at 10:30 AM VET / America/Caracas)
  dailySignalTipCron.start();

  // Start Daily Top Elite Trader Highlight cron (daily at 1:00 PM VET / America/Caracas)
  dailyTopTraderCron.start();

  // Start Daily Consolidated Class Report cron (daily at 7:00 PM VET / America/Caracas)
  dailyClassReportCron.start();

  // Start Weekly Consolidated Class Report cron (Sundays at 7:30 PM VET / America/Caracas)
  weeklyClassReportCron.start();

  // Start FOMO scraper health cron (only when FOMO is the active signal provider)
  if (config.signalProvider === 'fomo') {
    scraperHealthCron.start();
  }

  // Start fomo-resolver-api health cron (alerts on OOM restart bursts or heap near ceiling)
  resolverApiHealthCron.start();

  // Start daily FOMO pipeline latency digest (end-to-end freshness report to the
  // admin, so the polling tiers can be tuned on measured data, not on guesses).
  latencyReportCron.start();

  // Start FOMO ROI tracker cron (updates ROI since signal for the daily winners report)
  fomoRoiTrackerCron.start();

  // Start Subscription Lifecycle cron (manages VIP membership expirations, soft-kicks and renewal reminders)
  subscriptionLifecycleCron.start();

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
