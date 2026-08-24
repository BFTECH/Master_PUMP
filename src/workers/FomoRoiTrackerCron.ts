import cron from 'node-cron';
import FomoSignalRoi from '../models/FomoSignalRoi';
import { fetchTokenInfo } from '../engines/fomo/FomoMarketCap';
import { logger } from '../shared/logger';

/**
 * FomoRoiTrackerCron — updates ROI (since signal) for FOMO feed signals.
 * Every 15 minutes it re-checks the current market cap of each signaled token
 * (last 24h) via the pump.fun HTTP API (no Solana RPC) and records the latest
 * and peak ROI. Consumed by the DailyWinnersCron "ganadores del día" report.
 */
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
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const rows = await FomoSignalRoi.find({
      initialMarketCap: { $gt: 0 },
      firstSeenAt: { $gte: oneDayAgo },
    })
      .sort({ updatedAt: 1 })
      .limit(200)
      .lean();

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
          }
        );
        updated++;
      } catch (e: any) {
        logger.debug(`[FOMO_ROI] update failed for ${r.mint}: ${e.message}`);
      }
    }

    if (updated > 0) {
      logger.info(`[FOMO_ROI] Updated ROI for ${updated} signals.`);
    }
  }
}

export const fomoRoiTrackerCron = new FomoRoiTrackerCron();
