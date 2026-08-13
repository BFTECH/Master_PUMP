import mongoose from 'mongoose';
import Redis from 'ioredis';
import * as dotenv from 'dotenv';
import FomoWatchlist from './src/models/FomoWatchlist';
import ImmutableEvent from './src/models/ImmutableEvent';
import FomoBuyRecord from './src/models/FomoBuyRecord';
import SignalSourceModeConfig from './src/models/SignalSourceModeConfig';
import Alert from './src/models/Alert';

dotenv.config();

async function run() {
  console.log('Connecting to MongoDB...');
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/masterpump');
  
  console.log('Connecting to Redis...');
  const redis = new Redis(process.env.REDIS_URI || 'redis://localhost:6379');

  const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);

  console.log('--- FOMO WATCHLIST INDEX ---');
  const activeWallets = await FomoWatchlist.countDocuments({ enabled: true, wallet: { $exists: true, $ne: null } });
  const activeHandles = await FomoWatchlist.countDocuments({ enabled: true, handle: { $exists: true, $ne: null } });
  
  const latestWatchlistUpdate = await FomoWatchlist.findOne().sort({ updatedAt: -1 }).select('updatedAt');

  console.log(`Active Wallets: ${activeWallets}`);
  console.log(`Active Handles: ${activeHandles}`);
  console.log(`Last Watchlist Update: ${latestWatchlistUpdate?.updatedAt}`);

  console.log('--- EVENT COUNTS (Last 6 Hours) ---');
  
  // Try to find the raw ingestion events from ImmutableEvents.
  // Assuming FOMO buys have type = 'FOMO_BUY' or similar, let's just count all events in the last 6 hours
  const rawEventsCount = await ImmutableEvent.countDocuments({ createdAt: { $gte: sixHoursAgo } });
  console.log(`Raw ImmutableEvents: ${rawEventsCount}`);

  // FomoBuyRecords (Accepted events?)
  const fomoBuyCount = await FomoBuyRecord.countDocuments({ createdAt: { $gte: sixHoursAgo } });
  const latestFomoBuy = await FomoBuyRecord.findOne().sort({ createdAt: -1 }).select('createdAt');
  console.log(`FOMO Buy Records: ${fomoBuyCount}, Latest: ${latestFomoBuy?.createdAt}`);

  // Signals (Maybe stored in another collection or ConvergenceDetector)
  // Let's check Alert collection
  const alertsCount = await Alert.countDocuments({ createdAt: { $gte: sixHoursAgo } });
  const latestAlert = await Alert.findOne().sort({ createdAt: -1 }).select('createdAt');
  console.log(`Alerts: ${alertsCount}, Latest: ${latestAlert?.createdAt}`);

  // Also check Redis queues (BullMQ)
  console.log('--- BULLMQ QUEUES ---');
  const keys = await redis.keys('bull:*:*');
  // Just find distinct queues
  const queues = new Set();
  keys.forEach(k => {
    const parts = k.split(':');
    if (parts.length >= 2) queues.add(parts[1]);
  });
  
  for (const q of Array.from(queues)) {
    const waiting = await redis.llen(`bull:${q}:wait`);
    const active = await redis.llen(`bull:${q}:active`);
    console.log(`Queue ${q} - waiting: ${waiting}, active: ${active}`);
  }

  // Check Redis Convergence detector TTLs or keys
  const convKeys = await redis.keys('convergence:*');
  console.log(`Active Convergence Keys: ${convKeys.length}`);

  // Let's also read the signal source mode config to see if Top Traders are set
  const config = await SignalSourceModeConfig.findOne();
  console.log(`Top Traders Selected: ${config?.topTraders?.length || 0}`);

  mongoose.disconnect();
  redis.disconnect();
}

run().catch(console.error);
