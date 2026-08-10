import SmartWallet from '../../models/SmartWallet';
import { NormalizedTrade } from '../../ingestion/types';
import { logger } from '../../shared/logger';
import { WalletScorer } from './WalletScorer';
import { ClusterDetector } from './ClusterDetector';
import { riskAnalysisQueue } from '../../queue/queues';

export class SmartMoneyEngine {
  /**
   * Process a trade executed by a monitored/smart wallet.
   */
  public async handleSmartWalletTrade(event: NormalizedTrade): Promise<void> {
    try {
      const wallet = event.wallet;
      const mint = event.mint;

      logger.info(`[SMART_MONEY_ENGINE] Processing trade from tracked wallet ${wallet} on token ${mint}`);

      // 1. Find or create the SmartWallet profile
      let profile = await SmartWallet.findOne({ wallet });
      if (!profile) {
        profile = new SmartWallet({
          wallet,
          winrate: 50, // Neutro
          profitability: 0,
          avgHoldTime: 300,
          tokensPumped: 0,
          tokensRugged: 0,
          entryScore: 50,
          rugAssociationScore: 0,
          totalTrades: 1,
          lastTradeAt: new Date(),
          firstSeenAt: new Date(),
          tags: ['monitored']
        });
        await profile.save();
      }

      // 2. Perform asynchronous score recalculation for the wallet
      await WalletScorer.recalculateScores(wallet);

      // 3. Detect funding source & recycling in background
      if (!profile.fundingWallet) {
        ClusterDetector.detectFundingCluster(wallet).catch(err => {
          logger.error(`[SMART_MONEY_ENGINE] Error detecting funding source for ${wallet}:`, err.message);
        });
      }

      if (!profile.tags.includes('recycled') && !profile.tags.includes('established')) {
        ClusterDetector.detectRecycling(wallet).then(async (isRecycled) => {
          if (isRecycled) {
            await SmartWallet.findOneAndUpdate(
              { wallet },
              { $addToSet: { tags: 'recycled' } }
            );
          } else {
            await SmartWallet.findOneAndUpdate(
              { wallet },
              { $addToSet: { tags: 'established' } }
            );
          }
        }).catch(() => {});
      }

      // 4. Run coordinated buy detection for this token
      await ClusterDetector.detectCoordinatedBuys(mint);

      // 5. Enqueue token for risk analysis and scoring updates (P3: throttle — max 1 per 30s)
      const { QueueManager } = await import('../../queue/QueueManager');
      const redis = QueueManager.getRedisConnection();
      const riskThrottleKey = `pulse:risk:throttle:${mint}`;
      const canEnqueueRisk = await redis.set(riskThrottleKey, '1', 'PX', 30000, 'NX');
      if (canEnqueueRisk === 'OK') {
        await riskAnalysisQueue.add('risk-analysis', { mint }, { jobId: `risk-analysis__${mint}`, removeOnComplete: true, removeOnFail: true });
      } else {
        logger.debug(`[SMART_MONEY_ENGINE] Risk analysis throttled for ${mint}`);
      }

    } catch (error: any) {
      logger.error(`[SMART_MONEY_ENGINE] Error handling trade from ${event.wallet}:`, error.message);
    }
  }
}
