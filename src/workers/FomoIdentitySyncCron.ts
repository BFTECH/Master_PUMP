import cron from 'node-cron';
import { FomoIdentitySync } from '../engines/fomo/FomoIdentitySyncService';
import { smartWalletPerformanceTrackerCron } from '../engines/smartMoney/SmartWalletPerformanceTracker';
import { logger } from '../shared/logger';

/**
 * FomoIdentitySyncCron — keeps the SmartWallet collection in sync with active
 * FOMO identities so the top-trader lists can GROW with genuinely qualifying
 * traders (criterion stays strict — selection happens downstream in
 * liveReputation / TopTradersAutoCalibrationCron, never here).
 *
 * WHY IT EXISTS:
 *   FomoIdentitySync was never wired to any scheduler, so identities resolved
 *   after the one-time backfill had no SmartWallet doc → invisible to the
 *   reputation engine and the hourly top-20 calibration (e.g. a trader with
 *   115 live wins at 98% coverage was not even a candidate).
 *
 * BEHAVIOR (every 30 min, offset from the performance tracker):
 *   1. Create/link SmartWallet docs for every active+verified identity missing
 *      one (FomoIdentity is canonical — see FomoIdentitySyncService).
 *   2. When new wallets appeared, run one immediate evaluation pass so their
 *      live metrics populate now instead of waiting several 30-min cycles.
 */
export class FomoIdentitySyncCron {
  private isRunning = false;

  public start() {
    // Offset from the performance tracker (:00/:30) so this creates docs first
    // and the tracker pass that follows picks them up immediately.
    cron.schedule('5,35 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.runSync();
      } catch (error: any) {
        logger.error('[FOMO_SYNC_CRON] Error during identity→wallet sync:', error.message);
      } finally {
        this.isRunning = false;
      }
    });

    // Run once at boot so the collection converges right after a deploy.
    this.runSync().catch((err) => {
      logger.error('[FOMO_SYNC_CRON] Initial sync error:', err.message);
    });

    logger.info('[FOMO_SYNC_CRON] FOMO Identity → SmartWallet sync initialized (every 30 min).');
  }

  private async runSync(): Promise<void> {
    const report = await FomoIdentitySync.syncActiveVerifiedIdentities();
    logger.info(
      `[FOMO_SYNC_CRON] Sync pass done: ${report.synced}/${report.toSync} wallets needed sync ` +
      `(${report.total} active verified identities in DB).`
    );

    // Newly visible wallets have no live metrics yet — evaluate them right away
    // (up to 100 per pass) so the next hourly top-20 calibration can include
    // them as soon as they qualify. The strict criterion is untouched.
    if (report.toSync > 0) {
      logger.info('[FOMO_SYNC_CRON] New wallets synced — running immediate evaluation pass...');
      await smartWalletPerformanceTrackerCron.processWallets();
    }
  }
}

export const fomoIdentitySyncCron = new FomoIdentitySyncCron();
