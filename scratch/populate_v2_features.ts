import mongoose from 'mongoose';
import { config } from '../src/shared/config';
import FeatureSnapshot from '../src/models/FeatureSnapshot';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';
import { MomentumV2Engine } from '../src/engines/alpha/MomentumV2Engine';
import { logger } from '../src/shared/logger';

async function run() {
  logger.info('=== STARTING HISTORICAL MOMENTUM V2 BACKFILL ===');
  await mongoose.connect(config.mongoUri);
  logger.info(`Connected to MongoDB: ${config.mongoUri}`);

  // Fetch all existing feature snapshots
  const snapshots = await FeatureSnapshot.find({});
  logger.info(`Found ${snapshots.length} feature snapshots to process.`);

  let successCount = 0;
  let failCount = 0;

  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i];
    const mint = snap.mint;
    const timestamp = snap.timestamp;

    if (i % 25 === 0 && i > 0) {
      logger.info(`Progress: processed ${i}/${snapshots.length} snapshots...`);
    }

    try {
      // 1. Fetch token details
      let token = await Token.findOne({ mint }).lean();
      if (!token) {
        // Fallback skeleton token if not in db
        token = {
          mint,
          symbol: 'UNKNOWN',
          name: 'UNKNOWN',
          marketcap: 0,
          buyVelocity: 0,
          momentum: 0
        } as any;
      }

      // 2. Fetch all trades for this mint address
      const trades = await Trade.find({ mint }).sort({ timestamp: 1 }).lean();

      // 3. Compute Momentum V2 features relative to the snapshot's timestamp
      const v2Features = await MomentumV2Engine.calculate(token as any, trades, timestamp);

      // 4. Update the FeatureSnapshot document
      await FeatureSnapshot.updateOne(
        { _id: snap._id },
        {
          $set: {
            'features.velocity_30s_pct': v2Features.velocity_30s_pct,
            'features.velocity_50swaps_pct': v2Features.velocity_50swaps_pct,
            'features.acceleration_30s_pct': v2Features.acceleration_30s_pct,
            'features.sell_acceleration_30s': v2Features.sell_acceleration_30s,
            'features.ewma_10': v2Features.ewma_10,
            'features.ewma_30': v2Features.ewma_30,
            'features.ewma_60': v2Features.ewma_60,
            'features.ewma_120': v2Features.ewma_120,
            'features.shannon_entropy': v2Features.shannon_entropy,
            'features.hhi_holdings': v2Features.hhi_holdings,
            'features.ofi_30s_pct': v2Features.ofi_30s_pct,
            'features.ofi_100swaps_pct': v2Features.ofi_100swaps_pct,
            'features.avg_holder_bayesian_score': v2Features.avg_holder_bayesian_score,
            'features.median_holder_survival_days': v2Features.median_holder_survival_days,
            'features.smart_money_ratio': v2Features.smart_money_ratio
          }
        }
      );

      successCount++;
    } catch (err: any) {
      logger.warn(`Failed to process snapshot for mint ${mint} at ${timestamp.toISOString()}: ${err.message}`);
      failCount++;
    }
  }

  logger.info(`=== BACKFILL FINISHED ===`);
  logger.info(`Success: ${successCount} | Failed: ${failCount}`);

  await mongoose.disconnect();
  logger.info('Disconnected from MongoDB.');
}

run().catch(err => {
  logger.error(`Critical backfill error: ${err.message}`);
  process.exit(1);
});
