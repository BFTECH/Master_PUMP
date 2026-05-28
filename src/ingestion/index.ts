import { connectDB } from '../utils/db';
import { logger } from '../shared/logger';
import { config } from '../shared/config';
import { MetricsCollector } from '../shared/metrics';
import { PumpPortalClient } from './PumpPortalClient';
import { newTokensQueue, tokenTradesQueue, accountTradesQueue } from '../queue/queues';
import SystemConfigModel, { getSystemConfig } from '../models/SystemConfig';
import IORedis from 'ioredis';

let trackedWallets = new Set<string>();
let refreshInterval: NodeJS.Timeout | null = null;
let redisSubscriber: IORedis | null = null;

async function loadTrackedWallets() {
  try {
    const sysConfig = await getSystemConfig();
    const currentWallets = sysConfig.trackedWallets || [];
    
    // Clear and update the Set
    trackedWallets.clear();
    currentWallets.forEach(w => trackedWallets.add(w));
    
    logger.info(`[INGESTION] Loaded ${trackedWallets.size} tracked smart wallets from DB.`);
  } catch (error: any) {
    logger.error('[INGESTION] Failed to load tracked wallets from DB:', error.message);
  }
}

async function startIngestion() {
  logger.info('Starting SolSwap Pulse AI Ingestion Service...');

  // 1. Connect to MongoDB
  await connectDB();

  // 2. Load initially tracked wallets
  await loadTrackedWallets();

  // Periodically reload tracked wallets every 60s to pick up runtime updates
  refreshInterval = setInterval(loadTrackedWallets, 60000);

  // 3. Initialize metrics reporting
  MetricsCollector.startReporting(60000);

  // 4. Initialize client
  const client = new PumpPortalClient();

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
            client.subscribeToken(cmd.mint);
            break;
          case 'unsubscribe_token':
            client.unsubscribeToken(cmd.mint);
            break;
          case 'subscribe_account':
            client.subscribeAccount(cmd.wallet);
            break;
          case 'unsubscribe_account':
            client.unsubscribeAccount(cmd.wallet);
            break;
          default:
            logger.warn(`[INGESTION] Unknown Redis command received: ${cmd.command}`);
        }
      } catch (err: any) {
        logger.error(`[INGESTION] Failed to process Redis command message:`, err.message);
      }
    }
  });

  // Register Event Handlers
  client.on('NEW_TOKEN', async (event) => {
    try {
      logger.debug(`[INGESTION] New token detected: ${event.symbol} (${event.mint})`);
      await newTokensQueue.add('new-token', event);
    } catch (err: any) {
      logger.error('[INGESTION] Failed to enqueue NEW_TOKEN event:', err.message);
      MetricsCollector.incrementError('INGESTION_QUEUE');
    }
  });

  client.on('TRADE', async (event) => {
    try {
      // Route based on whether the trader is a tracked smart wallet
      if (trackedWallets.has(event.wallet)) {
        logger.debug(`[INGESTION] Smart wallet trade: ${event.wallet} traded ${event.mint}`);
        await accountTradesQueue.add('account-trade', event);
      } else {
        await tokenTradesQueue.add('token-trade', event);
      }
    } catch (err: any) {
      logger.error('[INGESTION] Failed to enqueue TRADE event:', err.message);
      MetricsCollector.incrementError('INGESTION_QUEUE');
    }
  });

  client.on('MIGRATION', async (event) => {
    try {
      logger.info(`[INGESTION] Token migrated to Raydium: ${event.mint} -> Pool: ${event.pool}`);
      await tokenTradesQueue.add('migration', event);
    } catch (err: any) {
      logger.error('[INGESTION] Failed to enqueue MIGRATION event:', err.message);
      MetricsCollector.incrementError('INGESTION_QUEUE');
    }
  });

  // Connect to PumpPortal WebSocket stream
  client.connect();

  // Subscribe client to all tracked wallets
  trackedWallets.forEach(wallet => {
    client.subscribeAccount(wallet);
  });

  // Handle graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}. Shutting down Ingestion Service...`);
    if (refreshInterval) clearInterval(refreshInterval);
    if (redisSubscriber) {
      try {
        await redisSubscriber.quit();
      } catch (err: any) {
        logger.error('[INGESTION] Error closing Redis command subscriber:', err.message);
      }
    }
    MetricsCollector.stopReporting();
    client.disconnect();
    
    // Close DB connection if needed
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startIngestion().catch(error => {
  logger.error('Fatal error starting Ingestion Service:', error);
  process.exit(1);
});
