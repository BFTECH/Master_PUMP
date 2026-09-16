import cron from 'node-cron';
import FomoSignalRoi from '../models/FomoSignalRoi';
import { fetchTokenInfo } from '../engines/fomo/FomoMarketCap';
import { logger } from '../shared/logger';
import { DEFAULT_EXIT_RULE, ExitRule } from '../engines/fomo/ExitRule';

/**
 * FomoRoiTrackerCron — updates ROI (since signal) for FOMO feed signals.
 * Every 15 minutes it re-checks the current market cap of each signaled token
 * via the pump.fun HTTP API (no Solana RPC) and records the latest and peak ROI.
 * Consumed by the DailyWinnersCron "ganadores del día" report.
 *
 * It also APPENDS a timestamped sample of the ROI path. maxRoi and latestRoi
 * cannot answer "did it hit +50% before -30%?" — that needs the ordered path,
 * which is what ExitRule.ts evaluates. The array is capped with $slice (a hard
 * bound, not a hope).
 */
export const MAX_ROI_SAMPLES = 96; // 24h at one sample per 15 min

/** Cron cadence. The dense window below is expressed in these units. */
export const SAMPLE_INTERVAL_MS = 15 * 60 * 1000;

/**
 * The dense window: OPEN trades, i.e. every signal whose exit-rule horizon has
 * not closed yet, plus one extra cadence so the observation nearest the deadline
 * is still captured.
 */
export function denseWindowStart(
  nowMs: number,
  rule: ExitRule = DEFAULT_EXIT_RULE,
  cadenceMs: number = SAMPLE_INTERVAL_MS
): number {
  return nowMs - (rule.horizonMs + cadenceMs);
}

/**
 * Per-cycle caps. The dense set is bounded by how many signals land in ~75 min
 * (tens, not hundreds), so it always fits: every OPEN trade is sampled every
 * cycle. The coarse cap keeps the rest of the 24h window rotating.
 */
export const DENSE_PASS_LIMIT = 300;
export const COARSE_PASS_LIMIT = 200;
export class FomoRoiTrackerCron {
  private isRunning = false;

  public start() {
    cron.schedule('*/15 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.processRoi();
      } catch (error: any) {
        logger.error(`[FOMO_ROI] Error: ${error.message}`);
      } finally {
        this.isRunning = false;
      }
    });

    logger.info('[FOMO_ROI] Cron initialized (runs every 15 mins).');
  }

  private async processRoi(): Promise<void> {
    const now = Date.now();
    const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000);
    const denseFrom = new Date(denseWindowStart(now));

    // TWO PASSES, because one shared cursor cannot serve two different jobs.
    //
    // Before this split, every tracked token competed for the same 200-slot
    // budget sorted by oldest-updated. With ~780 tokens in the 24h window that
    // left roughly ONE sample per 60-min horizon, and first touch is undecidable
    // from a single observation — the exit rule silently degraded into a time
    // stop. The DENSE pass dedicates the budget to the open trades first, so each
    // of them gets ~4-5 in-horizon samples.
    //
    // The COARSE pass keeps latestRoi/maxRoi fresh for the rest of the window:
    // DailyWinnersCron and SmartWalletPerformanceTracker read those, so narrowing
    // the whole job to the horizon would trade one report's accuracy for another's.
    const dense = await FomoSignalRoi.find({
      initialMarketCap: { $gt: 0 },
      firstSeenAt: { $gte: denseFrom },
    })
      .sort({ updatedAt: 1 })
      .limit(DENSE_PASS_LIMIT)
      .lean();

    const coarse = await FomoSignalRoi.find({
      initialMarketCap: { $gt: 0 },
      firstSeenAt: { $gte: oneDayAgo, $lt: denseFrom },
    })
      .sort({ updatedAt: 1 })
      .limit(COARSE_PASS_LIMIT)
      .lean();

    const rows = [...dense, ...coarse];
    if (rows.length === 0) return;

    let updated = 0;
    for (const r of rows as any[]) {
      try {
        const info = await fetchTokenInfo(r.mint);
        if (info.marketCap <= 0 || !r.initialMarketCap || r.initialMarketCap <= 0) continue;

        const roi = ((info.marketCap - r.initialMarketCap) / r.initialMarketCap) * 100;
        const maxRoi = Math.max(Number(r.maxRoi) || roi, roi);

        await FomoSignalRoi.updateOne(
          { _id: r._id },
          {
            $set: {
              latestMarketCap: info.marketCap,
              latestRoi: roi,
              maxRoi,
              symbol: info.symbol || r.symbol,
              updatedAt: new Date(),
            },
            // Append to the path, keeping only the most recent MAX_ROI_SAMPLES.
            $push: {
              samples: { $each: [{ t: Date.now(), roi }], $slice: -MAX_ROI_SAMPLES },
            },
          }
        );
        updated++;
      } catch (e: any) {
        logger.debug(`[FOMO_ROI] update failed for ${r.mint}: ${e.message}`);
      }
    }

    if (updated > 0) {
      logger.info(
        `[FOMO_ROI] Updated ROI for ${updated} signals ` +
        `(open ${dense.length} / history ${coarse.length}).`
      );
    }
  }
}

export const fomoRoiTrackerCron = new FomoRoiTrackerCron();
