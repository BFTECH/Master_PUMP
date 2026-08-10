import Trade from '../../models/Trade';
import Token from '../../models/Token';
import SmartWallet from '../../models/SmartWallet';
import { logger } from '../../shared/logger';
import { WalletScorer } from './WalletScorer';

/**
 * AutoProfiler — Periodically scans recent trades to auto-discover wallets
 * with strong performance patterns and adds them to the SmartWallet database.
 *
 * Runs every 10 minutes via a cron-style interval.
 *
 * Criteria for auto-profiling:
 * - Wallet has traded 3+ different tokens in the last 24h
 * - At least 1 trade was an early entry (within first 5 min of token creation)
 * - Net profitable across observed trades
 */
export class AutoProfiler {
  private static intervalTimer: NodeJS.Timeout | null = null;
  private static readonly PROFILE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
  private static readonly LOOKBACK_MS = 24 * 60 * 60 * 1000; // 24 hours
  private static readonly MIN_TOKENS_TRADED = 3;
  private static readonly EARLY_ENTRY_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

  /**
   * Start the auto-profiler cron.
   */
  public static start(): void {
    if (this.intervalTimer) {
      logger.warn('[AUTO_PROFILER] Already running, skipping start.');
      return;
    }

    logger.info(`[AUTO_PROFILER] Starting auto-profiler (every ${this.PROFILE_INTERVAL_MS / 60000} min).`);

    // Run immediately on start, then on interval
    this.runProfileCycle().catch(err =>
      logger.error('[AUTO_PROFILER] Error in initial cycle:', err.message)
    );

    this.intervalTimer = setInterval(() => {
      this.runProfileCycle().catch(err =>
        logger.error('[AUTO_PROFILER] Error in scheduled cycle:', err.message)
      );
    }, this.PROFILE_INTERVAL_MS);
  }

  /**
   * Stop the auto-profiler cron.
   */
  public static stop(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
      logger.info('[AUTO_PROFILER] Stopped.');
    }
  }

  /**
   * Single profiling cycle: scan recent trades, identify candidate wallets,
   * create SmartWallet profiles, and recalculate their scores.
   */
  private static async runProfileCycle(): Promise<void> {
    const cycleStart = Date.now();
    const lookbackDate = new Date(Date.now() - this.LOOKBACK_MS);

    try {
      // 1. Find all wallets that have traded 3+ distinct tokens in the last 24h
      const pipeline = [
        { $match: { timestamp: { $gte: lookbackDate }, side: 'buy' } },
        { $group: {
          _id: '$wallet',
          distinctMints: { $addToSet: '$mint' },
          totalBuySol: { $sum: '$amountSol' },
          tradeCount: { $sum: 1 },
          earliestTrade: { $min: '$timestamp' },
        }},
        { $match: {
          $expr: { $gte: [{ $size: '$distinctMints' }, this.MIN_TOKENS_TRADED] }
        }},
        { $limit: 200 }, // Cap per cycle to avoid overload
      ];

      const candidates = await Trade.aggregate(pipeline);

      if (candidates.length === 0) {
        logger.debug('[AUTO_PROFILER] No new candidates found this cycle.');
        return;
      }

      logger.info(`[AUTO_PROFILER] Found ${candidates.length} candidate wallets to evaluate.`);

      let profiledCount = 0;

      for (const candidate of candidates) {
        const wallet = candidate._id as string;

        // Skip if already profiled
        const existing = await SmartWallet.findOne({ wallet }).lean();
        if (existing) continue;

        // 2. Check if at least 1 trade was an early entry
        const mints = candidate.distinctMints as string[];
        let hasEarlyEntry = false;

        for (const mint of mints) {
          const token = await Token.findOne({ mint }).lean();
          if (!token || !token.firstSeenAt) continue;

          const tokenCreatedAt = new Date(token.firstSeenAt).getTime();
          const earlyBuy = await Trade.findOne({
            wallet,
            mint,
            side: 'buy',
            timestamp: {
              $gte: new Date(tokenCreatedAt),
              $lte: new Date(tokenCreatedAt + this.EARLY_ENTRY_WINDOW_MS),
            },
          }).lean();

          if (earlyBuy) {
            hasEarlyEntry = true;
            break;
          }
        }

        if (!hasEarlyEntry) continue;

        // 3. Check net profitability: total sells > total buys
        const sellAgg = await Trade.aggregate([
          { $match: { wallet, timestamp: { $gte: lookbackDate }, side: 'sell' } },
          { $group: { _id: null, totalSellSol: { $sum: '$amountSol' } } },
        ]);
        const totalSellSol = sellAgg.length > 0 ? sellAgg[0].totalSellSol : 0;

        if (totalSellSol <= candidate.totalBuySol) continue;

        // 4. Create SmartWallet profile
        const profile = new SmartWallet({
          wallet,
          winrate: 50,
          profitability: ((totalSellSol - candidate.totalBuySol) / candidate.totalBuySol) * 100,
          avgHoldTime: 300,
          tokensPumped: 0,
          tokensRugged: 0,
          entryScore: 60, // Above neutral — they passed screening
          rugAssociationScore: 0,
          totalTrades: candidate.tradeCount,
          lastTradeAt: new Date(),
          firstSeenAt: candidate.earliestTrade,
          tags: ['auto_profiled', 'early_buyer'],
        });
        await profile.save();

        // 5. Recalculate full scores from trade history
        await WalletScorer.recalculateScores(wallet);

        profiledCount++;

        // Safety limit per cycle
        if (profiledCount >= 50) {
          logger.info('[AUTO_PROFILER] Reached per-cycle profile limit (50). Stopping early.');
          break;
        }
      }

      const elapsed = Date.now() - cycleStart;
      logger.info(`[AUTO_PROFILER] Cycle complete: ${profiledCount} new wallets profiled in ${elapsed}ms.`);
    } catch (error: any) {
      logger.error('[AUTO_PROFILER] Error in profile cycle:', error.message);
    }
  }
}
