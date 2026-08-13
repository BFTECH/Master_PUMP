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
import FomoBuyRecord from '../../models/FomoBuyRecord';
import { FomoBuyEvent } from './types';
import { SolanaTradeAttributionEngine } from './SolanaTradeAttributionEngine';

const solanaAttributionEngine = new SolanaTradeAttributionEngine();

// ── BuyEvent Ledger persistence ────────────────────────────────────────
// Pure observability: persists every detected BUY to MongoDB.
// Does NOT influence Telegram alerts, convergence, or any decision logic.
async function persistBuyEvent(event: FomoBuyEvent): Promise<void> {
  try {
    await FomoBuyRecord.create({
      wallet: event.wallet,
      handle: event.handle || undefined,
      tokenMint: event.tokenMint,
      signature: event.signature,
      solSpent: event.baseAmount || 0,
      tokenReceived: event.tokenAmount || 0,
      confidence: event.confidence || 'NONE',
      detectionReason: event.detectionReason || '',
      swapProgramDetected: event.swapProgramDetected ?? false,
      swapProgram: event.swapProgram || undefined,
      fomoTiers: event.tiers || [],
      fomoVerified: event.fomoVerified ?? false,
      smartWalletReputation: event.smartWalletReputation || undefined,
      qualityScore: event.qualityScore ?? undefined,
      marketCap: event.marketCap || undefined,
      liquidity: event.liquidity || undefined,
      detectedAt: event.timestamp || new Date(),
      detectionLatencyMs: event.detectionLatencyMs,
      source: 'fomo_wallet_monitor',
    });
  } catch (err: any) {
    // Duplicate signature (code 11000) is expected and harmless
    // — polling can see the same tx in consecutive cycles
    if (err.code === 11000) return;
    throw err;
  }
}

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

  // Wire monitor → convergence + event ledger
  fomoWalletMonitor.on('buy', (event) => {
    // Path 1: Feed main Convergence pipeline (NEW — This handles all Telegram alerts and aggregation)
    // Fire-and-forget: don't block the monitor, don't crash on error
    ConvergenceDetector.registerFomoBuy(event).catch((err: any) => {
      logger.debug(`[FOMO→CONVERGENCE] registerFomoBuy error (${event.wallet}→${event.tokenMint}): ${err.message}`);
    });

    // Path 3: BuyEvent Ledger (NEW — observability, no behavior change)
    // Fire-and-forget: pure persistence, never blocks alerts or convergence
    persistBuyEvent(event).catch((err: any) => {
      logger.debug(`[FOMO→LEDGER] Persist error: ${err.message}`);
    });
  });

  // Start the monitor
  await fomoWalletMonitor.start();

  // Start the identity correlation engine
  solanaAttributionEngine.start();

  // NOTE: Browser resolution API is served by the standalone `fomo-resolver-api`
  // process (standalone_fomo_api.js) on port 3005. Do NOT start it here to avoid
  // an EADDRINUSE conflict on that port.
  logger.info('[FOMO] Monitor running. Waiting for BUY events...');
}

const shutdown = (signal: string) => {
  logger.info(`[FOMO] ${signal} received. Shutting down...`);
  solanaAttributionEngine.stop();
  fomoWalletMonitor.stop();
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch((err: any) => {
  logger.error(`[FOMO] Fatal error: ${err.message}`);
  process.exit(1);
});
