/**
 * backfill-fomo-reputation.ts — one-off Route B backfill.
 * =============================================================================
 * The SmartWalletPerformanceTrackerCron previously ran against the never-
 * populated SmartWalletTrade collection, so every wallet stayed OBSERVED and
 * got lastEvaluatedAt set with no data. This script:
 *   1. Clears lastEvaluatedAt on all SmartWallets (so they are pending again).
 *   2. Runs the same feed-derived evaluation (FomoBuyRecord + FomoSignalRoi)
 *      to compute winRate/ROI and let WalletReputationEngine assign tiers.
 *
 * Usage: npx ts-node scripts/backfill-fomo-reputation.ts
 */
import dotenv from 'dotenv';
dotenv.config();

import { connectDB } from '../src/utils/db';
import { logger } from '../src/shared/logger';
import SmartWallet from '../src/models/SmartWallet';
import { smartWalletPerformanceTrackerCron } from '../src/engines/smartMoney/SmartWalletPerformanceTracker';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  await connectDB();

  const reset = await SmartWallet.updateMany({}, { $unset: { lastEvaluatedAt: '' } });
  logger.info(`[BACKFILL] Reset lastEvaluatedAt on ${reset.modifiedCount} SmartWallets.`);

  // Drive the tracker until no wallet remains pending (handles >100 wallets).
  let passes = 0;
  let pending = 1;
  while (pending > 0 && passes < 10) {
    pending = await SmartWallet.countDocuments({
      $or: [
        { lastEvaluatedAt: { $exists: false } },
        { lastEvaluatedAt: { $lte: new Date(Date.now() - 30 * 60 * 1000) } },
      ],
    });
    if (pending === 0) break;
    logger.info(`[BACKFILL] Pass ${passes + 1}: ${pending} wallets pending.`);
    await smartWalletPerformanceTrackerCron.processWallets();
    await sleep(2000);
    passes++;
  }

  const byRep: any[] = await SmartWallet.aggregate([
    { $group: { _id: '$reputation', n: { $sum: 1 } } },
    { $sort: { n: -1 } },
  ]);
  logger.info(`[BACKFILL] Complete. Reputation distribution: ${JSON.stringify(byRep)}`);
  process.exit(0);
}

main().catch((e: any) => {
  logger.error(`[BACKFILL] Failed: ${e.message}`);
  process.exit(1);
});
