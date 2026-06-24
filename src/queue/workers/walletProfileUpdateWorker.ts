import { Worker } from 'bullmq';
import { QueueManager } from '../QueueManager';
import { QUEUE_NAMES } from '../queues';
import WalletProfile from '../../models/WalletProfile';
import { logger } from '../../shared/logger';

export const walletProfileUpdateWorker = new Worker(
  QUEUE_NAMES.WALLET_PROFILE_UPDATE,
  async (job) => {
    const { wallets, mint, outcome, roi24h } = job.data as {
      wallets: string[];
      mint: string;
      outcome: 'graduated' | 'dead' | 'rugged';
      roi24h: number;
    };

    logger.info(`[walletProfileUpdateWorker] Updating ${wallets.length} wallet profiles for mint ${mint} with outcome=${outcome} and roi=${roi24h.toFixed(1)}%`);

    const batchSize = 25;
    for (let i = 0; i < wallets.length; i += batchSize) {
      const batch = wallets.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (wallet) => {
          try {
            let p = await WalletProfile.findOne({ wallet });
            if (!p) {
              p = new WalletProfile({ wallet });
            }

            // 1. Update basic counts
            p.tokensBought += 1;
            p.historicalParticipations += 1;

            if (outcome === 'graduated') {
              p.graduatedTokensBought += 1;
            } else if (outcome === 'dead') {
              p.deadTokensBought += 1;
            } else if (outcome === 'rugged') {
              p.rugTokensBought += 1;
            }

            // 2. Append history and slice to last 100 items to avoid document bloat
            p.history.push({
              roi24h,
              outcome,
              timestamp: new Date()
            });
            if (p.history.length > 100) {
              p.history = p.history.slice(-100);
            }

            // 3. Compute temporal statistics
            const now = Date.now();
            const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
            const ninetyDaysAgo = now - 90 * 24 * 60 * 60 * 1000;

            const recent30d = p.history.filter(h => h.timestamp.getTime() >= thirtyDaysAgo);
            const recent90d = p.history.filter(h => h.timestamp.getTime() >= ninetyDaysAgo);

            p.last30dParticipations = recent30d.length;

            // Recent 30d Win Rate and ROI
            if (recent30d.length > 0) {
              const winCount30d = recent30d.filter(h => h.roi24h >= 20).length;
              p.recentWinRate20pct = winCount30d / recent30d.length;
              p.recentAvgROI24h = recent30d.reduce((sum, h) => sum + h.roi24h, 0) / recent30d.length;
            } else {
              p.recentWinRate20pct = 0.10;
              p.recentAvgROI24h = -20;
            }

            // Recent 90d Success Rate
            if (recent90d.length > 0) {
              const graduatedCount90d = recent90d.filter(h => h.outcome === 'graduated').length;
              p.recent90dSuccessRate = graduatedCount90d / recent90d.length;
            } else {
              p.recent90dSuccessRate = 0.20;
            }

            // 4. Compute all-time statistics from history
            const allTimeSR = p.tokensBought > 0 ? (p.graduatedTokensBought / p.tokensBought) : 0.20;
            const successRate = 0.4 * allTimeSR + 0.6 * p.recent90dSuccessRate;

            const totalWinCount = p.history.filter(h => h.roi24h >= 20).length;
            const winRateAllTime = p.history.length > 0 ? (totalWinCount / p.history.length) : 0.10;

            p.winRate20pct = winRateAllTime;
            p.avgROI24h = p.history.reduce((sum, h) => sum + h.roi24h, 0) / p.history.length;

            // Median ROI
            const rois = p.history.map(h => h.roi24h).sort((a, b) => a - b);
            const mid = Math.floor(rois.length / 2);
            p.medianROI24h = rois.length % 2 !== 0 ? rois[mid] : (rois[mid - 1] + rois[mid]) / 2;

            // 5. Quality Score and Quality Confidence
            p.qualityConfidence = Math.min(1.0, Math.log10(p.tokensBought + 1) / 2);
            p.qualityScore = 0.7 * successRate + 0.3 * winRateAllTime;

            p.lastSeenAt = new Date();
            p.lastOutcomeAt = new Date();

            await p.save();
          } catch (err: any) {
            logger.error(`[walletProfileUpdateWorker] Failed to update profile for wallet ${wallet}:`, err.message);
          }
        })
      );
    }
  },
  {
    connection: QueueManager.getRedisConnection() as any,
    concurrency: 2, // Process updates smoothly to avoid db contention
  }
);

logger.info('Initialized Wallet Profile Update Worker.');

export async function closeWalletProfileUpdateWorker() {
  await walletProfileUpdateWorker.close();
}
