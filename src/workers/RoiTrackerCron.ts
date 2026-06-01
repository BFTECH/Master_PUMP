import cron from 'node-cron';
import Alert from '../models/Alert';
import Token from '../models/Token';
import { logger } from '../shared/logger';

export class RoiTrackerCron {
  private isRunning = false;

  public start() {
    // Run every 15 minutes
    cron.schedule('*/15 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      logger.info('[ROI_TRACKER] Starting ROI update cycle...');

      try {
        await this.processSnapshots();
      } catch (error: any) {
        logger.error('[ROI_TRACKER] Error during ROI update:', error.message);
      } finally {
        this.isRunning = false;
        logger.info('[ROI_TRACKER] ROI update cycle finished.');
      }
    });

    logger.info('[ROI_TRACKER] Cron job initialized (runs every 15 mins).');
  }

  private async processSnapshots() {
    const now = Date.now();
    const oneHourMs = 60 * 60 * 1000;
    const sixHoursMs = 6 * oneHourMs;
    const twentyFourHoursMs = 24 * oneHourMs;

    // Find alerts that need 1h update
    const alerts1h = await Alert.find({
      'roiSnapshots.roi1h': { $exists: false },
      createdAt: { $lte: new Date(now - oneHourMs) }
    }).limit(20);

    // Find alerts that need 6h update
    const alerts6h = await Alert.find({
      'roiSnapshots.roi6h': { $exists: false },
      createdAt: { $lte: new Date(now - sixHoursMs) }
    }).limit(20);

    // Find alerts that need 24h update
    const alerts24h = await Alert.find({
      'roiSnapshots.roi24h': { $exists: false },
      createdAt: { $lte: new Date(now - twentyFourHoursMs) }
    }).limit(20);

    const allToUpdate = [
      ...alerts1h.map(a => ({ alert: a, type: '1h' })),
      ...alerts6h.map(a => ({ alert: a, type: '6h' })),
      ...alerts24h.map(a => ({ alert: a, type: '24h' }))
    ];

    if (allToUpdate.length === 0) {
      logger.debug('[ROI_TRACKER] No alerts pending ROI update.');
      return;
    }

    logger.info(`[ROI_TRACKER] Updating ROI for ${allToUpdate.length} alerts...`);

    for (const item of allToUpdate) {
      const { alert, type } = item;
      try {
        let currentMc = 0;
        try {
          // Fetch real-time marketcap directly from pump.fun frontend API to avoid stale DB records
          const apiRes = await fetch(`https://frontend-api-v3.pump.fun/coins/${alert.tokenMint}`);
          if (apiRes.ok) {
            const data: any = await apiRes.json();
            if (data && typeof data.usd_market_cap === 'number') {
              currentMc = data.usd_market_cap;
              logger.debug(`[ROI_TRACKER] Fetched real-time MC for ${alert.tokenMint} from pump.fun: $${currentMc}`);
            }
          } else {
            logger.warn(`[ROI_TRACKER] Pump.fun API returned status ${apiRes.status} for ${alert.tokenMint}`);
          }
        } catch (apiErr: any) {
          logger.warn(`[ROI_TRACKER] Failed to fetch real-time marketcap from pump.fun for ${alert.tokenMint}: ${apiErr.message}`);
        }

        // Fallback to MongoDB if API failed
        if (!currentMc) {
          const token = await Token.findOne({ mint: alert.tokenMint }, { marketcap: 1 }).lean();
          if (token && token.marketcap) {
            currentMc = token.marketcap;
          }
        }

        if (!currentMc) {
          logger.debug(`[ROI_TRACKER] Token ${alert.tokenMint} has no marketcap, skipping ${type} ROI.`);
          continue;
        }

        const initialMc = alert.marketcapAtAlert;

        let roi = 0;
        if (initialMc && initialMc > 0) {
          roi = ((currentMc - initialMc) / initialMc) * 100;
        }

        if (!alert.roiSnapshots) {
          alert.roiSnapshots = {};
        }

        if (type === '1h') alert.roiSnapshots.roi1h = roi;
        if (type === '6h') alert.roiSnapshots.roi6h = roi;
        if (type === '24h') alert.roiSnapshots.roi24h = roi;

        await alert.save();
        logger.debug(`[ROI_TRACKER] Updated ${type} ROI for ${alert.tokenMint}: ${roi.toFixed(2)}%`);

      } catch (err: any) {
        logger.warn(`[ROI_TRACKER] Failed to update ROI for ${alert.tokenMint}: ${err.message}`);
      }
    }
  }
}

export const roiTrackerCron = new RoiTrackerCron();
