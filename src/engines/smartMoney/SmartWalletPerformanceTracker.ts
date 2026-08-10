import cron from 'node-cron';
import { logger } from '../../shared/logger';
import SmartWallet from '../../models/SmartWallet';
import SmartWalletTrade from '../../models/SmartWalletTrade';
import Token from '../../models/Token';
import { WalletReputationEngine } from './WalletReputation';

export class SmartWalletPerformanceTrackerCron {
  private isRunning = false;

  public start() {
    // Run every 30 minutes
    cron.schedule('*/30 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      logger.info('[PERFORMANCE_TRACKER] Starting SmartWallet performance update cycle...');

      try {
        await this.processWallets();
      } catch (error: any) {
        logger.error('[PERFORMANCE_TRACKER] Error during performance update:', error.message);
      } finally {
        this.isRunning = false;
        logger.info('[PERFORMANCE_TRACKER] Performance update cycle finished.');
      }
    });

    logger.info('[PERFORMANCE_TRACKER] Cron job initialized (runs every 30 mins).');
  }

  private async processWallets() {
    const now = Date.now();
    const thirtyMinsAgo = new Date(now - 30 * 60 * 1000);
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

    // Find up to 100 wallets that haven't been evaluated in the last 30 minutes
    const wallets = await SmartWallet.find({
      $or: [
        { lastEvaluatedAt: { $exists: false } },
        { lastEvaluatedAt: { $lte: thirtyMinsAgo } }
      ]
    }).limit(100);

    if (wallets.length === 0) {
      logger.debug('[PERFORMANCE_TRACKER] No wallets pending evaluation.');
      return;
    }

    logger.info(`[PERFORMANCE_TRACKER] Evaluating performance for ${wallets.length} wallets...`);

    for (const wallet of wallets) {
      try {
        // Fetch up to 50 recent trades (buys) for this wallet within the last 7 days
        const trades = await SmartWalletTrade.find({
          address: wallet.address,
          side: 'buy',
          timestamp: { $gte: sevenDaysAgo }
        }).sort({ timestamp: -1 }).limit(50).lean();

        if (trades.length === 0) {
          wallet.lastEvaluatedAt = new Date();
          await wallet.save();
          continue;
        }

        let wins = 0;
        let losses = 0;
        let totalRoi = 0;
        const rois: number[] = [];

        // Evaluate each trade
        for (const trade of trades) {
          const entryMc = trade.entryMarketCap;
          if (!entryMc || entryMc <= 0) continue;

          // Find current MC of token
          // In an advanced version, this would check historical MC or max observed MC,
          // but for V1 we use the latest known MC in our DB or current MC from an API
          const token = await Token.findOne({ mint: trade.mint }, { marketcap: 1 }).lean();
          const currentMc = token?.marketcap || 0;
          
          if (currentMc > 0) {
            const roi = ((currentMc - entryMc) / entryMc) * 100;
            rois.push(roi);
            totalRoi += roi;

            if (currentMc > entryMc) {
              wins++;
            } else {
              losses++;
            }
          }
        }

        if (rois.length > 0) {
          wallet.wins = wins;
          wallet.losses = losses;
          wallet.tradesObserved = wins + losses;
          wallet.winRate = wins / (wins + losses);
          wallet.avgROI = totalRoi / rois.length;

          rois.sort((a, b) => a - b);
          const mid = Math.floor(rois.length / 2);
          wallet.medianROI = rois.length % 2 !== 0 ? rois[mid] : (rois[mid - 1] + rois[mid]) / 2;
        }

        wallet.lastEvaluatedAt = new Date();
        await wallet.save();

        // Let the WalletReputation Engine re-evaluate its tier based on the new metrics
        await WalletReputationEngine.evaluateReputation(wallet.address);

      } catch (walletErr: any) {
        logger.error(`[PERFORMANCE_TRACKER] Error evaluating wallet ${wallet.address}: ${walletErr.message}`);
      }
    }
  }
}

export const smartWalletPerformanceTrackerCron = new SmartWalletPerformanceTrackerCron();
