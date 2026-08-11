import { connectDB } from '../utils/db';
import { logger } from '../shared/logger';
import { config } from '../shared/config';
import { MetricsCollector } from '../shared/metrics';

// ─── PROCESS-LEVEL CRASH GUARDS ──────────────────────────────────────────────
process.on('unhandledRejection', (reason: any) => {
  logger.error('[INGESTION] Unhandled Promise Rejection:', reason?.message || reason);
});
process.on('uncaughtException', (error: Error) => {
  logger.error('[INGESTION] Uncaught Exception:', error.message, error.stack);
  // Allow PM2 to restart gracefully instead of instant crash
  setTimeout(() => process.exit(1), 1000);
});
// ─────────────────────────────────────────────────────────────────────────────
import { HealthMonitor } from '../shared/HealthMonitor';
import { PumpPortalClient } from './PumpPortalClient';
import { PumpDevClient } from './PumpDevClient';
import { HybridRequestManager } from './HybridRequestManager';
import { DexPollingClient } from './DexPollingClient';
import { PollingScheduler } from '../engines/pollingScheduler/PollingScheduler';
import { newTokensQueue, tokenTradesQueue, accountTradesQueue } from '../queue/queues';
import SystemConfigModel, { getSystemConfig } from '../models/SystemConfig';
import WalletProfile from '../models/WalletProfile';
import SmartWallet from '../models/SmartWallet';
import IORedis from 'ioredis';
import { startMemoryMonitoring } from '../shared/memMonitor';
import { EventLakeCollector } from './EventLakeCollector';
import { OnChainDiscoverySource } from '../engines/discovery/OnChainDiscoverySource';
import { ConvergenceDetector } from '../engines/smartMoney/ConvergenceDetector';
import { FomoEnrichmentService } from '../engines/smartMoney/FomoEnrichmentService';

let trackedWallets = new Set<string>();
let refreshInterval: NodeJS.Timeout | null = null;
let redisSubscriber: IORedis | null = null;

async function loadTrackedWallets(pumpPortalClient: PumpPortalClient) {
  try {
    const sysConfig = await getSystemConfig();
    const configWallets = sysConfig.trackedWallets || [];
    
    // PRIMARY SOURCE: ELITE/TRUSTED SmartWallets (trackingEnabled !== false)
    // This fixes the root cause where only 3 WalletProfiles were tracking-enabled
    // when 19 SmartWallets exist as ELITE/TRUSTED.
    const smartWallets = await SmartWallet.find({
      reputation: { $in: ['ELITE', 'TRUSTED'] },
      trackingEnabled: { $ne: false }
    }, { address: 1, wallet: 1 }).limit(100).lean();
    const smartWalletAddrs = smartWallets.map((sw: any) => sw.address || sw.wallet).filter(Boolean);
    
    // SECONDARY SOURCE: WalletProfiles meeting strict quality criteria (legacy)
    const eliteProfiles = await WalletProfile.find({
      $or: [
        { historicalParticipations: { $gte: 5 }, winRate20pct: { $gte: 0.75 }, medianROI24h: { $gte: 1.00 } },
        { historicalParticipations: { $gte: 3 }, winRate20pct: { $gte: 0.60 }, medianROI24h: { $gte: 0.50 } }
      ]
    }, { wallet: 1 }).limit(100).lean();
    const profileWallets = eliteProfiles.map((p: any) => p.wallet).filter(Boolean);
    
    const dbWallets = [...new Set([...smartWalletAddrs, ...profileWallets])];
    const walletSet = new Set([...configWallets, ...dbWallets]);
    const currentWallets = Array.from(walletSet).slice(0, 100);

    // Clear and update the Set
    const oldWallets = new Set(trackedWallets);
    trackedWallets.clear();
    currentWallets.forEach(w => trackedWallets.add(w));
    
    logger.info(`[INGESTION] SMART_MONEY_TRACKING_BOOTSTRAP tracked=${currentWallets.length} smartWalletsEliteTrusted=${smartWalletAddrs.length} walletProfiles=${profileWallets.length} configWallets=${configWallets.length}`);
        logger.info(`[INGESTION] Loaded ${trackedWallets.size} tracked smart wallets from DB.`);

    // Subscribe to new ones, unsubscribe from removed ones
    for (const w of currentWallets) {
      if (!oldWallets.has(w)) {
        pumpPortalClient.subscribeAccount(w);
      }
    }
    for (const w of oldWallets) {
      if (!trackedWallets.has(w)) {
        pumpPortalClient.unsubscribeAccount(w);
      }
    }
  } catch (error: any) {
    logger.error('[INGESTION] Failed to load tracked wallets from DB:', error.message);
  }
}

async function startIngestion() {
  startMemoryMonitoring('pulse-ingestion');
  logger.info('Starting SolSwap Pulse Hyrbrid Ingestion Service...');

  // 1. Connect to MongoDB
  await connectDB();

  // 2. Initialize metrics and health reporting
  MetricsCollector.startReporting(60000);

  // 3. Initialize dual-source WebSocket clients
  const pumpPortalClient = new PumpPortalClient();
  const pumpDevClient = new PumpDevClient();
  const dexClient = new DexPollingClient();

  // 3.5 Initialize Smart Money Pipeline Core Components
  OnChainDiscoverySource.start();
  ConvergenceDetector.initialize();
  // FomoEnrichmentService auto-starts its timer on instantiation

  // 4. Load initially tracked wallets
  await loadTrackedWallets(pumpPortalClient);

  // Periodically reload tracked wallets every 60s
  refreshInterval = setInterval(() => loadTrackedWallets(pumpPortalClient), 60000);

  // 5. Initialize Redis command subscriber
  redisSubscriber = new IORedis(config.redisUrl);
  redisSubscriber.on('error', (err) => logger.error('[INGESTION] Redis Command Subscriber error:', err));
  
  await redisSubscriber.subscribe('pulse:ingestion:commands');
  redisSubscriber.on('message', async (channel, message) => {
    if (channel === 'pulse:ingestion:commands') {
      try {
        const cmd = JSON.parse(message);
        logger.info(`[INGESTION] Received Redis command: ${message}`);
        
        switch (cmd.command) {
          case 'subscribe_token':
            pumpPortalClient.subscribeToken(cmd.mint);
            break;
          case 'unsubscribe_token':
            pumpPortalClient.unsubscribeToken(cmd.mint);
            break;
          case 'subscribe_account':
            pumpPortalClient.subscribeAccount(cmd.wallet);
            trackedWallets.add(cmd.wallet);
            break;
          case 'unsubscribe_account':
            pumpPortalClient.unsubscribeAccount(cmd.wallet);
            trackedWallets.delete(cmd.wallet);
            break;
          default:
            logger.warn(`[INGESTION] Unknown Redis command received: ${cmd.command}`);
        }
      } catch (err: any) {
        logger.error(`[INGESTION] Failed to process Redis command message:`, err.message);
      }
    }
  });

  // Handler for Candidate Token routing
  const handleNewTokenCandidate = async (event: any) => {
    try {
      // 1. Collect in raw, immutable Event Lake
      await EventLakeCollector.collect('NEW_TOKEN', event.mint, event);

      // Pass candidate to the HybridRequestManager to lock, filter, and analyze
      await HybridRequestManager.handleCandidate(event);
    } catch (err: any) {
      logger.error('[INGESTION] Failed to process candidate NEW_TOKEN event:', err.message);
      MetricsCollector.incrementError('INGESTION_CANDIDATE');
    }
  };

  // Register PumpPortal Client Event Handlers
  pumpPortalClient.on('NEW_TOKEN', handleNewTokenCandidate);

  pumpPortalClient.on('TRADE', async (event) => {
    try {
      // 1. Collect in raw, immutable Event Lake
      await EventLakeCollector.collect('TRADE', event.mint, event);

      // 2. Discover/Update Candidate Wallets using Local Filtering -> SmartWallet Registry -> Convergence
      if (event.side === 'buy') {
        const mc = event.marketCapSol ? event.marketCapSol : (event.amountSol || 0); // rough proxy if missing
        await OnChainDiscoverySource.processTrade(event.wallet, event.mint, true, mc);
      }

      // 3. Only route to legacy queues if the trader is a tracked smart wallet (for backward compatibility tracking if needed)
      if (trackedWallets.has(event.wallet)) {
        logger.debug(`[INGESTION] [PumpPortal] Smart wallet trade: ${event.wallet} traded ${event.mint}`);
        await accountTradesQueue.add('account-trade', event);
      }

      // 4. Enqueue trade for real-time metrics collection
      await tokenTradesQueue.add('token-trade', event);
    } catch (err: any) {
      logger.error('[INGESTION] Failed to process TRADE event:', err.message);
      MetricsCollector.incrementError('INGESTION_QUEUE');
    }
  });

  pumpPortalClient.on('MIGRATION', async (event) => {
    try {
      logger.info(`[INGESTION] [PumpPortal] Token migrated to Raydium: ${event.mint} -> Pool: ${event.pool}`);
      
      // Collect raw MIGRATION event
      await EventLakeCollector.collect('MIGRATION', event.mint, event);

      await tokenTradesQueue.add('migration', event);
    } catch (err: any) {
      logger.error('[INGESTION] Failed to enqueue MIGRATION event:', err.message);
      MetricsCollector.incrementError('INGESTION_QUEUE');
    }
  });

  // Register PumpDev Client Event Handlers
  pumpDevClient.on('NEW_TOKEN', handleNewTokenCandidate);

  pumpDevClient.on('MIGRATION', async (event) => {
    try {
      logger.info(`[INGESTION] [PumpDev] Token migrated to Raydium: ${event.mint} -> Pool: ${event.pool}`);

      // Collect raw MIGRATION event
      await EventLakeCollector.collect('MIGRATION', event.mint, event);

      await tokenTradesQueue.add('migration', event);
    } catch (err: any) {
      logger.error('[INGESTION] Failed to enqueue MIGRATION event:', err.message);
      MetricsCollector.incrementError('INGESTION_QUEUE');
    }
  });

  // Connect WebSocket streams
  logger.info('[INGESTION] Connecting to PumpPortal stream...');
  pumpPortalClient.connect();

  logger.info('[INGESTION] Connecting to PumpDev stream...');
  pumpDevClient.connect();

  logger.info('[INGESTION] Starting Multi-DEX Polling Client (Meteora, Raydium, Orca)...');
  dexClient.start();

  // Subscribe client to all tracked wallets
  trackedWallets.forEach(wallet => {
    pumpPortalClient.subscribeAccount(wallet);
  });

  // Handle graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}. Shutting down Ingestion Service...`);
    const forceExitTimeout = setTimeout(() => {
      logger.error('[INGESTION] Forced exit after 15s shutdown timeout');
      process.exit(1);
    }, 15000);

    if (refreshInterval) clearInterval(refreshInterval);
    if (redisSubscriber) {
      try {
        await redisSubscriber.quit();
      } catch (err: any) {
        logger.error('[INGESTION] Error closing Redis command subscriber:', err.message);
      }
    }
    
    // Stop metrics reporting and cancel polling scheduler timeouts
    MetricsCollector.stopReporting();
    PollingScheduler.cancelAll();
    
    // Disconnect clients
    pumpPortalClient.disconnect();
    pumpDevClient.disconnect();
    // Stop background services
    FomoEnrichmentService.stop();
    OnChainDiscoverySource.stop();
    
    clearTimeout(forceExitTimeout);
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startIngestion().catch(error => {
  logger.error('Fatal error starting Ingestion Service:', error);
  process.exit(1);
});
