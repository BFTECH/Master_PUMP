/**
 * FOMO Smart Money Entry Monitor — Main Entry Point
 *
 * Decoupled layer that monitors verified FOMO trader wallets for BUY activity
 * and sends Telegram alerts. Does NOT modify AlphaScoreEngine, RiskEngine,
 * ConvergenceDetector, or the existing signal pipeline.
 *
 * Runs as a standalone PM2 process: pulse-fomo
 */

import dotenv from 'dotenv';
dotenv.config();

import { connectDB } from '../../utils/db';
import { logger } from '../../shared/logger';
import { fomoWalletMonitor } from './FomoWalletMonitor';
import { fomoAlertService } from './FomoAlertService';
import { ConvergenceDetector } from '../smartMoney/ConvergenceDetector';

async function main() {
  logger.info('══════════════════════════════════════════════');
  logger.info(' FOMO Smart Money Entry Monitor');
  logger.info('══════════════════════════════════════════════');

  // Connect to MongoDB
  await connectDB();
  logger.info('[FOMO] MongoDB connected');

  // Initialize Telegram alerts
  fomoAlertService.init();

  // Initialize ConvergenceDetector (cleanup timer)
  ConvergenceDetector.initialize();
  logger.info('[FOMO] ConvergenceDetector initialized for pipeline feed');

  // Wire monitor → alert + convergence pipeline
  fomoWalletMonitor.on('buy', (event) => {
    // Path 1: Telegram alert (existing)
    fomoAlertService.sendAlert(event).catch(err => {
      logger.error(`[FOMO] Alert send error: ${err.message}`);
    });

    // Path 2: Feed main Convergence pipeline (NEW — bypasses PumpPortal)
    // Fire-and-forget: don't block the alert, don't crash on error
    ConvergenceDetector.registerSmartMoneyBuy(
      event.tokenMint,
      event.wallet,
      event.marketCap || 0
    ).catch(err => {
      logger.debug(`[FOMO→CONVERGENCE] registerSmartMoneyBuy error (${event.wallet}→${event.tokenMint}): ${err.message}`);
    });
  });

  // Start the monitor
  await fomoWalletMonitor.start();

  logger.info('[FOMO] Monitor running. Waiting for BUY events...');
}

// Graceful shutdown
const shutdown = (signal: string) => {
  logger.info(`[FOMO] ${signal} received. Shutting down...`);
  fomoWalletMonitor.stop();
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch(err => {
  logger.error(`[FOMO] Fatal error: ${err.message}`);
  process.exit(1);
});
