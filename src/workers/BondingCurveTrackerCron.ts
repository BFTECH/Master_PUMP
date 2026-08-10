/**
 * BondingCurveTrackerCron.ts
 * Periodically queries the Solana Tracker API for active tokens to capture
 * bonding curve progress snapshots. These snapshots enable future backtesting
 * of bonding curve-based entry strategies.
 *
 * Rate limits (configurable via env):
 *   Free tier:   2,500 req/month → ~1 token every 30 min
 *   Advanced:  200,000 req/month → ~50 tokens every 5 min
 *   Pro:     1,000,000 req/month → ~200 tokens every 5 min
 *
 * The cron intelligently prioritizes:
 *   1. Tokens never queried (new entries)
 *   2. Tokens near graduation thresholds (70%+ but not yet queried recently)
 *   3. Tokens with oldest lastCurveSnapshotAt
 */
import cron from 'node-cron';
import Token from '../models/Token';
import { SolanaTrackerClient, BondingCurveData } from '../providers/SolanaTrackerClient';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

const ACTIVE_STATUSES = ['candidate', 'promising', 'high_conviction_candidate'];

// Configurable batch size and interval
const BATCH_SIZE = parseInt(process.env.BONDING_CURVE_BATCH_SIZE || '5', 10);
const CRON_SCHEDULE = process.env.BONDING_CURVE_CRON_SCHEDULE || '*/15 * * * *'; // every 15 min
const MIN_RECHECK_INTERVAL_MS = 5 * 60 * 1000; // don't re-query same token within 5 min

export class BondingCurveTrackerCron {
  private isRunning = false;

  public start() {
    // Only start if API key is configured
    if (!config.solanaTrackerApiKey) {
      logger.info('[BONDING_CURVE_TRACKER] Cron DISABLED — SOLANA_TRACKER_API_KEY not set.');
      return;
    }

    SolanaTrackerClient.setApiKey(config.solanaTrackerApiKey);

    cron.schedule(CRON_SCHEDULE, async () => {
      if (this.isRunning) {
        logger.debug('[BONDING_CURVE_TRACKER] Previous run still in progress. Skipping.');
        return;
      }
      this.isRunning = true;

      try {
        await this.captureSnapshots();
      } catch (err: any) {
        logger.error(`[BONDING_CURVE_TRACKER] Error: ${err.message}`);
      } finally {
        this.isRunning = false;
      }
    });

    logger.info(`[BONDING_CURVE_TRACKER] Cron initialized (schedule: ${CRON_SCHEDULE}, batch: ${BATCH_SIZE})`);
  }

  /**
   * Selects up to BATCH_SIZE active tokens and captures their bonding curve state.
   * Priority: never-queried > near graduation > oldest snapshot.
   */
  private async captureSnapshots() {
    const minCheckTime = new Date(Date.now() - MIN_RECHECK_INTERVAL_MS);

    // Find tokens that need querying. Priority tiers:
    // Tier 1: Never queried active tokens
    const tier1 = await Token.find({
      status: { $in: ACTIVE_STATUSES },
      lastCurveSnapshotAt: { $exists: false },
    }).limit(BATCH_SIZE).select('mint symbol').lean();

    let targets = tier1;

    // Tier 2: Near graduation (70%+) active tokens not queried recently
    if (targets.length < BATCH_SIZE) {
      const remaining = BATCH_SIZE - targets.length;
      const tier2 = await Token.find({
        status: { $in: ACTIVE_STATUSES },
        lastCurveSnapshotAt: { $lt: minCheckTime },
        _id: { $nin: targets.map(t => t._id) },
        marketcap: { $gte: 70_000 * 0.7 }, // ~$52K = 70% of bonding curve
      }).limit(remaining).select('mint symbol').lean();
      targets = [...targets, ...tier2];
    }

    // Tier 3: Oldest lastCurveSnapshotAt
    if (targets.length < BATCH_SIZE) {
      const remaining = BATCH_SIZE - targets.length;
      const tier3 = await Token.find({
        status: { $in: ACTIVE_STATUSES },
        lastCurveSnapshotAt: { $lt: minCheckTime },
        _id: { $nin: targets.map(t => t._id) },
      }).sort({ lastCurveSnapshotAt: 1 }).limit(remaining).select('mint symbol').lean();
      targets = [...targets, ...tier3];
    }

    if (targets.length === 0) {
      logger.debug('[BONDING_CURVE_TRACKER] No tokens to query.');
      return;
    }

    logger.info(`[BONDING_CURVE_TRACKER] Capturing curve snapshots for ${targets.length} tokens...`);

    let captured = 0;
    let failed = 0;

    for (const t of targets) {
      try {
        const data = await SolanaTrackerClient.getTokenData(t.mint);
        if (!data) { failed++; continue; }

        // Push snapshot subdocument, keep only last 100
        await Token.updateOne(
          { mint: t.mint },
          {
            $push: {
              bondingCurveSnapshots: {
                $each: [{
                  timestamp: new Date(),
                  curveProgress: data.curveProgress ?? 0,
                  marketCap: data.marketCap,
                  liquidity: data.liquidity,
                  holders: data.holders,
                  graduated: data.graduated,
                }],
                $slice: -100,
              },
            },
            $set: { lastCurveSnapshotAt: new Date() },
          }
        );

        captured++;
        logger.debug(
          `[BONDING_CURVE_TRACKER] ${t.symbol || t.mint.substring(0, 8)}: ` +
          `${data.curveProgress?.toFixed(1) ?? '?'}% curve` +
          (data.graduated ? ' (graduated)' : '')
        );
      } catch (err: any) {
        failed++;
        logger.warn(`[BONDING_CURVE_TRACKER] Failed for ${t.mint.substring(0, 8)}: ${err.message}`);
      }
    }

    const stats = SolanaTrackerClient.getStats();
    logger.info(
      `[BONDING_CURVE_TRACKER] Done: ${captured} captured, ${failed} failed. ` +
      `Total API calls: ${stats.requestCount}`
    );
  }

  /**
   * Manual trigger for testing or ad-hoc queries.
   */
  public async captureForToken(mint: string): Promise<BondingCurveData | null> {
    if (!config.solanaTrackerApiKey) {
      logger.warn('[BONDING_CURVE_TRACKER] Cannot capture: API key not set.');
      return null;
    }
    SolanaTrackerClient.setApiKey(config.solanaTrackerApiKey);
    return SolanaTrackerClient.getTokenData(mint);
  }
}

export const bondingCurveTrackerCron = new BondingCurveTrackerCron();
