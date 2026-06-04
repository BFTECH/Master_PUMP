import cron from 'node-cron';
import { MarketRegimeManager } from '../engines/alpha/MarketRegimeManager';
import { logger } from '../shared/logger';

export class MarketRegimeCron {
  private isRunning = false;

  public start() {
    // Run every 2 minutes
    cron.schedule('*/2 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      logger.info('[REGIME_CRON] Starting periodic regime update...');

      try {
        await MarketRegimeManager.updateRegime();
      } catch (error: any) {
        logger.error('[REGIME_CRON] Error during regime update:', error.message);
      } finally {
        this.isRunning = false;
        logger.info('[REGIME_CRON] Periodic regime update cycle finished.');
      }
    });

    logger.info('[REGIME_CRON] Market Regime Cron initialized (runs every 2 mins).');
  }
}

export const marketRegimeCron = new MarketRegimeCron();
