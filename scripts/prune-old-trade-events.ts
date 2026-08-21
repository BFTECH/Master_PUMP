/**
 * prune-old-trade-events — creates TTL index and prunes stale raw swap events
 * =============================================================================
 * Ensures the 14-day TTL index is created on `fomotradeevents` and purges any
 * historical swap events older than 14 days to keep MongoDB lightweight.
 *
 * Usage:
 *   NODE_PATH=node_modules node -r dotenv/config dist/scripts/prune-old-trade-events.js
 *   or run directly with node
 */

import dotenv from 'dotenv';
dotenv.config();

import mongoose from 'mongoose';
import FomoTradeEvent from '../src/models/FomoTradeEvent';

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

async function main() {
  console.log('Connecting to MongoDB...');
  await mongoose.connect(MONGO_URI);
  const db = mongoose.connection.db!;

  console.log('Syncing MongoDB indexes for FomoTradeEvent (including 14-day TTL)...');
  await FomoTradeEvent.syncIndexes();

  const indexes = await db.collection('fomotradeevents').indexes();
  console.log('Current indexes on fomotradeevents:');
  for (const idx of indexes) {
    console.log(`- ${idx.name}: ${JSON.stringify(idx.key)} ${idx.expireAfterSeconds ? `(TTL: ${idx.expireAfterSeconds}s / ${idx.expireAfterSeconds / 86400} days)` : ''}`);
  }

  const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000);
  const totalBefore = await db.collection('fomotradeevents').countDocuments();
  const oldEventsCount = await db.collection('fomotradeevents').countDocuments({
    createdAt: { $lt: fourteenDaysAgo }
  });

  console.log(`\nCollection Stats:`);
  console.log(`- Total events in collection: ${totalBefore}`);
  console.log(`- Events older than 14 days: ${oldEventsCount}`);

  if (oldEventsCount > 0) {
    console.log(`Purging ${oldEventsCount} events older than 14 days...`);
    const deleteRes = await db.collection('fomotradeevents').deleteMany({
      createdAt: { $lt: fourteenDaysAgo }
    });
    console.log(`Deleted ${deleteRes.deletedCount} old events.`);
  } else {
    console.log('No events older than 14 days found. TTL index will automatically prune in background.');
  }

  const totalAfter = await db.collection('fomotradeevents').countDocuments();
  console.log(`- Total events remaining: ${totalAfter}`);

  await mongoose.disconnect();
  console.log('Done.');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
