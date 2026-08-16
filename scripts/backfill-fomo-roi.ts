/**
 * backfill-fomo-roi — fills in missing ROI baselines for FOMO feed signals
 * =============================================================================
 * FomoSignalRoi snapshots the market cap the FIRST time a token is signaled
 * (pump.fun HTTP API, no RPC). Tokens signaled BEFORE that feature shipped have
 * no FomoSignalRoi doc, so they show "Sin ROI" in the daily winners report.
 *
 * Since the historical MC at signal time is not recoverable, this backfills the
 * baseline with the CURRENT market cap: ROI for those tokens is tracked "since
 * backfill", not "since signal". Idempotent — re-running finds nothing new.
 *
 * Usage:
 *   npx ts-node scripts/backfill-fomo-roi.ts            # apply
 *   npx ts-node scripts/backfill-fomo-roi.ts --dry-run  # report only
 */

import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

import mongoose from 'mongoose';
import { fetchTokenInfo } from '../src/engines/fomo/FomoMarketCap';

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await mongoose.connect(MONGO_URI);
  const db = mongoose.connection.db!;

  const buys = db.collection('fomobuyrecords');
  const roi = db.collection('fomosignalrois');

  const oneDayAgo = new Date(Date.now() - 24 * 3600 * 1000);
  const mints: string[] = await buys.distinct('tokenMint', {
    source: 'fomo_feed_signal',
    detectedAt: { $gte: oneDayAgo },
  });

  const tracked: string[] = await roi.distinct('mint', { initialMarketCap: { $gt: 0 } });
  const trackedSet = new Set(tracked);
  const missing = mints.filter((m) => m && !trackedSet.has(m));

  console.log(`[BACKFILL] ${mints.length} tokens signaled (24h), ${tracked.length} with baseline, ${missing.length} missing.`);

  let backfilled = 0;
  let skipped = 0;

  for (const mint of missing) {
    const info = await fetchTokenInfo(mint);
    if (info.marketCap <= 0) {
      console.log(`[BACKFILL] skip ${mint} (no market cap available)`);
      skipped++;
      continue;
    }
    const now = new Date();
    const doc = {
      mint,
      symbol: info.symbol,
      initialMarketCap: info.marketCap,
      latestMarketCap: info.marketCap,
      latestRoi: 0,
      maxRoi: 0,
      firstSeenAt: now,
      updatedAt: now,
    };
    if (dryRun) {
      console.log(`[BACKFILL] (dry-run) would upsert ${mint} baseline=${info.marketCap} ($${info.symbol || '?'})`);
    } else {
      await roi.updateOne({ mint }, { $setOnInsert: doc }, { upsert: true });
      console.log(`[BACKFILL] backfilled ${mint} baseline=${info.marketCap} ($${info.symbol || '?'})`);
    }
    backfilled++;
    await sleep(150); // gentle rate limit on pump.fun
  }

  console.log(`[BACKFILL] done — ${backfilled} backfilled, ${skipped} skipped${dryRun ? ' (DRY RUN)' : ''}.`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('[BACKFILL] fatal:', err);
  process.exit(1);
});
