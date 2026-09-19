/**
 * FOMO Smart Money Entry Monitor — Main Entry Point
 *
 * Decoupled layer that monitors verified FOMO trader wallets for BUY activity
 * and sends Telegram alerts. This is the only active signal pipeline (the
 * legacy AlphaScoreEngine/RiskEngine were removed).
 *
 * Runs as a standalone PM2 process: pulse-fomo
 */

import dotenv from 'dotenv';
dotenv.config();

import { connectDB } from '../../utils/db';
import { logger } from '../../shared/logger';
import { startMemoryMonitoring } from '../../shared/memMonitor';

// ─── PROCESS-LEVEL CRASH GUARDS ──────────────────────────────────────────────
process.on('unhandledRejection', (reason: any) => {
  logger.error('[PULSE_FOMO] Unhandled Promise Rejection:', reason?.message || reason);
});
process.on('uncaughtException', (error: Error) => {
  logger.error('[PULSE_FOMO] Uncaught Exception:', error.message, error.stack);
  setTimeout(() => process.exit(1), 1000);
});
// ─────────────────────────────────────────────────────────────────────────────
import { config } from '../../shared/config';
import { resolveQuoteSpend } from '../../shared/quoteSpend';
import { fomoWalletMonitor } from './FomoWalletMonitor';
import { fomoFeedSignalSource } from './FomoFeedSignalSource';
import { fomoAlertService } from './FomoAlertService';
import { ConvergenceDetector } from '../smartMoney/ConvergenceDetector';
import FomoBuyRecord from '../../models/FomoBuyRecord';
import FomoSignalRoi from '../../models/FomoSignalRoi';
import { FomoBuyEvent } from './types';
import { SolanaTradeAttributionEngine } from './SolanaTradeAttributionEngine';
import { fetchTokenInfo } from './FomoMarketCap';

const solanaAttributionEngine = new SolanaTradeAttributionEngine();

// ── BuyEvent Ledger persistence ────────────────────────────────────────
// Pure observability: persists every detected BUY to MongoDB.
// Does NOT influence Telegram alerts, convergence, or any decision logic.
async function persistBuyEvent(event: FomoBuyEvent): Promise<void> {
  // Misma resolución que la convicción interna (una sola fuente de la magnitud
  // pagada): el ledger no puede discrepar del detector.
  const spend = resolveQuoteSpend(event);
  try {
    await FomoBuyRecord.create({
      wallet: event.wallet,
      handle: event.handle || undefined,
      tokenMint: event.tokenMint,
      signature: event.signature,
      solSpent: spend.solSpent,
      quoteSpent: spend.quoteSpent,
      quoteSymbol: spend.quoteSymbol,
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
      source: event.source || 'fomo_wallet_monitor',
    });
  } catch (err: any) {
    // Duplicate signature (code 11000) is expected and harmless
    // — polling can see the same tx in consecutive cycles
    if (err.code !== 11000) throw err;
  }

  // Snapshot the token's initial market cap so the daily "ganadores del día"
  // report and the reputation tracker can compute ROI since the signal (HTTP,
  // no RPC). Queued with retries — see enqueueInitialRoi for why a dropped
  // entry silently kills every buy of that token.
  enqueueInitialRoi(event.tokenMint);
}

// ── Initial-ROI snapshot with bounded retries ────────────────────────────────
// pump.fun returns HTTP 429 under burst, and the original fire-and-forget path
// DROPPED the token on the first failure. Without a FomoSignalRoi entry the ROI
// tracker never revisits the mint (it only queries `initialMarketCap > 0`), so
// EVERY buy of that token stays `unresolvedBuys` forever — and those buys can
// never become a live win/loss, which is exactly what the reputation tier and
// the top-trader filter read. Measured 2026-09-19: 3,644 orphan mints, and with
// them ~300 of the 495 observed wallets had no evaluable outcome at all.
//
// The queue is bounded on purpose (REGLA #3): at most SNAPSHOT_QUEUE_MAX mints
// tracked at once, ONE HTTP call at a time with a fixed gap (the bursts are what
// provoke the 429), and a fixed attempt cap that retries with linear backoff. A
// mint that never resolves is forgotten, never retried forever.
const SNAPSHOT_QUEUE_MAX = 500;
const SNAPSHOT_MAX_ATTEMPTS = 5;
const SNAPSHOT_RETRY_BASE_MS = 20_000;
const SNAPSHOT_CALL_GAP_MS = 300;

const snapshotQueue: string[] = [];
// Queued, in flight, or awaiting a retry — one slot per mint so a burst of buys
// on the same token costs one HTTP call, not one per trade.
const snapshotTracked = new Set<string>();
const snapshotAttempts = new Map<string, number>();
let snapshotDraining = false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Captures the token's market cap the FIRST time it is signaled, keyed by mint
 * in FomoSignalRoi. Returns true when the entry exists (freshly written or
 * already present), false when the provider gave no usable market cap (429,
 * dead/spam mint) — the caller decides whether to retry.
 */
async function captureInitialRoi(mint: string): Promise<boolean> {
  const existing = await FomoSignalRoi.findOne({ mint }).lean();
  if (existing && existing.initialMarketCap > 0) return true; // already captured

  const info = await fetchTokenInfo(mint);
  if (info.marketCap <= 0) return false;

  await FomoSignalRoi.updateOne(
    { mint },
    {
      $set: { symbol: info.symbol, updatedAt: new Date() },
      $setOnInsert: {
        initialMarketCap: info.marketCap,
        latestMarketCap: info.marketCap,
        firstSeenAt: new Date(),
        // Seed the ROI path at the signal itself so ExitRule has a defined
        // start before the first 15-min tracker cycle lands.
        samples: [{ t: Date.now(), roi: 0 }],
      },
    },
    { upsert: true }
  );
  return true;
}

function enqueueInitialRoi(mint: string): void {
  if (!mint || snapshotTracked.has(mint)) return;
  if (snapshotTracked.size >= SNAPSHOT_QUEUE_MAX) return;
  snapshotTracked.add(mint);
  snapshotQueue.push(mint);
  void drainInitialRoi();
}

async function drainInitialRoi(): Promise<void> {
  if (snapshotDraining) return;
  snapshotDraining = true;
  try {
    while (snapshotQueue.length > 0) {
      const mint = snapshotQueue.shift()!;
      let ok = false;
      try {
        ok = await captureInitialRoi(mint);
      } catch (e: any) {
        logger.debug(`[FOMO_ROI] snapshot failed for ${mint}: ${e.message}`);
      }

      if (ok) {
        snapshotTracked.delete(mint);
        snapshotAttempts.delete(mint);
      } else {
        const attempt = (snapshotAttempts.get(mint) || 0) + 1;
        if (attempt >= SNAPSHOT_MAX_ATTEMPTS) {
          snapshotTracked.delete(mint);
          snapshotAttempts.delete(mint);
          logger.debug(`[FOMO_ROI] gave up snapshot for ${mint} after ${attempt} attempts`);
        } else {
          snapshotAttempts.set(mint, attempt);
          // Re-queue at the tail AFTER a backoff, so a persistently failing mint
          // cannot block the ones behind it.
          setTimeout(() => {
            snapshotQueue.push(mint);
            void drainInitialRoi();
          }, SNAPSHOT_RETRY_BASE_MS * attempt);
        }
      }

      await sleep(SNAPSHOT_CALL_GAP_MS);
    }
  } finally {
    snapshotDraining = false;
  }
}

// Single routing path for any BUY event (wallet monitor OR feed signal).
function routeBuyEvent(event: FomoBuyEvent): void {
  // Path 1: main Convergence pipeline (Telegram alerts + aggregation)
  ConvergenceDetector.registerFomoBuy(event).catch((err: any) => {
    // Un error aquí significa una señal PERDIDA, así que se loguea como warn: en
    // debug era invisible con el nivel de log de producción (el evento quedaba
    // sin traza: ni gate, ni HOLD, ni evaluación).
    logger.warn(`[FOMO→CONVERGENCE] registerFomoBuy error (@${event.handle} ${event.tokenMint}): ${err.message}`);
  });

  // Path 2: BuyEvent ledger (observability only)
  persistBuyEvent(event).catch((err: any) => {
    logger.debug(`[FOMO→LEDGER] Persist error: ${err.message}`);
  });
}

async function main() {
  logger.info('══════════════════════════════════════════════');
  logger.info(' FOMO Smart Money Entry Monitor');
  logger.info('══════════════════════════════════════════════');

  // Connect to MongoDB
  await connectDB();
  logger.info('[FOMO] MongoDB connected');

  // Memory instrumentation. pulse-fomo is the ONLY process PM2 recycles for
  // exceeding `max_memory_restart` (192M) — and it was the only one WITHOUT the
  // monitor: `startMemoryMonitoring` is wired in ingestion/, queue/ and crons/, but
  // not here, so every recycle left zero evidence of WHAT was growing. One log line
  // a minute with the RSS / heapUsed / heapTotal / external / arrayBuffers split, so
  // "leak" and "ceiling too low" stop being a guessing game.
  //
  // Read-only logging: the forced-GC branch in memMonitor is inert without
  // `--expose-gc`, which this process does not run with.
  startMemoryMonitoring('pulse-fomo');
  logger.info('[FOMO] Memory monitor started (1 line/min)');

  // Initialize Telegram alerts
  fomoAlertService.init();

  // Initialize ConvergenceDetector (restores active convergences from Mongo +
  // cleanup timer). AWAITED on purpose: the signal sources below start emitting
  // right away, and a restore landing after a live event had already created a
  // buffer item would overwrite it (`buffer.set(mint, restored)`), silently
  // dropping that buyer.
  await ConvergenceDetector.initialize();
  logger.info('[FOMO] ConvergenceDetector initialized for pipeline feed');

  // Wire monitor → convergence + event ledger (evidence path; disabled by default in prod).
  if (config.fomoWalletMonitorEnabled) {
    fomoWalletMonitor.on('buy', (event) => {
      routeBuyEvent(event);
    });
  }

  // Wire feed signal source → convergence + event ledger (SAME pipeline).
  // This is the authoritative realtime path: the swap feed is keyed by handle
  // and does NOT depend on the (dormant) identity wallet being active on-chain.
  fomoFeedSignalSource.on('buy', (event) => {
    routeBuyEvent(event);
  });

  // Start the on-chain monitor (evidence) and the feed signal source (realtime signal).
  if (config.fomoWalletMonitorEnabled) {
    await fomoWalletMonitor.start();
  } else {
    logger.info('[FOMO] FomoWalletMonitor DISABLED (FOMO_WALLET_MONITOR=false). Signals come from the swap feed only.');
  }
  await fomoFeedSignalSource.start();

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
  if (config.fomoWalletMonitorEnabled) fomoWalletMonitor.stop();
  fomoFeedSignalSource.stop();
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch((err: any) => {
  logger.error(`[FOMO] Fatal error: ${err.message}`);
  process.exit(1);
});
