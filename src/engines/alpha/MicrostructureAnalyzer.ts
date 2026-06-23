import { PublicKey } from '@solana/web3.js';
import { RpcProvider } from '../../providers/RpcProvider';
import { CacheManager } from '../../shared/cache';
import SmartWallet from '../../models/SmartWallet';
import Trade from '../../models/Trade';
import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

export interface WalletMicrostructureResult {
  ageScore: number;      // Median age score in [0, 1] (where 1.0 is >= 30 days old)
  activityScore: number; // Median activity score in [0, 1] (where 1.0 is highly active)
}

export class MicrostructureAnalyzer {
  private static cachedQuantiles: number[] = [];
  private static lastQuantilesUpdate = 0;
  private static readonly QUANTILES_TTL_MS = 15 * 60 * 1000; // 15 minutes

  /**
   * Calculates dynamic deciles from recent trades in database to use as bins.
   */
  private static async checkAndUpdateQuantiles(): Promise<void> {
    const now = Date.now();
    if (this.cachedQuantiles.length > 0 && (now - this.lastQuantilesUpdate) < this.QUANTILES_TTL_MS) {
      return;
    }

    try {
      const recentTrades = await Trade.find({ side: 'buy' })
        .sort({ timestamp: -1 })
        .limit(1000)
        .select('amountSol')
        .lean();

      if (recentTrades.length < 100) return;
      const sorted = recentTrades.map(t => t.amountSol).sort((a, b) => a - b);

      const newQuantiles: number[] = [];
      for (let i = 1; i <= 9; i++) {
        const idx = Math.floor(sorted.length * (i / 10));
        newQuantiles.push(sorted[idx]);
      }
      this.cachedQuantiles = newQuantiles;
      this.lastQuantilesUpdate = now;
      logger.info(`[MICROSTRUCTURE_ANALYZER] Updated dynamic quantiles: [${newQuantiles.map(q => q.toFixed(3)).join(', ')}]`);
    } catch (err: any) {
      logger.warn(`[MICROSTRUCTURE_ANALYZER] Failed to update dynamic trade size quantiles: ${err.message}`);
    }
  }

  /**
   * Calculates wallet age and activity intensity scores for a cluster of wallets,
   * avoiding N+1 RPC calls by checking SmartWallet DB and local memory caches first.
   */
  public static async calculateWalletMicrostructure(wallets: string[]): Promise<WalletMicrostructureResult> {
    const uniqueWallets = [...new Set(wallets)];
    if (uniqueWallets.length === 0) {
      return { ageScore: 1.0, activityScore: 0.1 };
    }

    const ageScores: number[] = [];
    const activityScores: number[] = [];

    // 1. Batch query the local SmartWallet database
    let dbWallets: any[] = [];
    try {
      dbWallets = await SmartWallet.find({ wallet: { $in: uniqueWallets } }).lean();
    } catch (err: any) {
      logger.error(`[MICROSTRUCTURE_ANALYZER] Failed to fetch smart wallets: ${err.message}`);
    }

    const dbWalletAges = new Map<string, number>();
    const dbWalletActivity = new Map<string, number>();
    for (const w of dbWallets) {
      if (w.firstSeenAt) {
        dbWalletAges.set(w.wallet, Date.now() - new Date(w.firstSeenAt).getTime());
      }
      if (w.totalTrades) {
        dbWalletActivity.set(w.wallet, w.totalTrades);
      }
    }

    // 2. Fetch and evaluate each wallet
    for (const wallet of uniqueWallets) {
      // Case A: Exists in DB
      if (dbWalletAges.has(wallet)) {
        const ageDays = dbWalletAges.get(wallet)! / (1000 * 60 * 60 * 24);
        ageScores.push(Math.min(1.0, ageDays / 30));
        
        const activityCount = dbWalletActivity.get(wallet) || 1;
        activityScores.push(Math.min(1.0, activityCount / 50));
        continue;
      }

      // Case B: Exists in cache
      const cachedAgeDays = CacheManager.walletAgeCache.get(wallet);
      if (cachedAgeDays !== undefined) {
        ageScores.push(Math.min(1.0, cachedAgeDays / 30));
        
        // Cache has only age, estimate activity based on cache hit
        activityScores.push(0.1); 
        continue;
      }

      // Case C: Unseen wallet. Fetch transaction signatures from Solana RPC
      try {
        const signatures = await RpcProvider.execute(async (conn) => {
          return await conn.getSignaturesForAddress(new PublicKey(wallet), { limit: 50 });
        }, 'normal');

        let ageDays = 30; // Max age default for mature wallets
        if (signatures.length < 50 && signatures.length > 0) {
          const oldestSig = signatures[signatures.length - 1];
          if (oldestSig.blockTime) {
            const birthMs = oldestSig.blockTime * 1000;
            ageDays = (Date.now() - birthMs) / (1000 * 60 * 60 * 24);
          }
        }

        CacheManager.walletAgeCache.set(wallet, ageDays);
        ageScores.push(Math.min(1.0, ageDays / 30));
        activityScores.push(Math.min(1.0, signatures.length / 50));
      } catch (err) {
        // Fallback default: neutral age, low activity
        ageScores.push(0.5);
        activityScores.push(0.1);
      }
    }

    // Compute medians to eliminate outlier noise
    const median = (arr: number[]) => {
      if (arr.length === 0) return 0;
      const sorted = [...arr].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };

    return {
      ageScore: median(ageScores),
      activityScore: median(activityScores)
    };
  }

  /**
   * Calculates Shannon entropy of trade sizes using dynamic decile quantiles.
   * uniform trade sizes (bot patterns) = low entropy; diverse sizes (humans) = high entropy.
   */
  public static async calculateTradeSizeEntropy(amountsSol: number[]): Promise<number> {
    if (amountsSol.length < 5) return 1.0;

    await this.checkAndUpdateQuantiles();
    
    // Fallback quantiles based on historical Pump.fun distribution if cache is empty
    const quantiles = this.cachedQuantiles.length === 9
      ? this.cachedQuantiles
      : [0.02, 0.05, 0.10, 0.20, 0.40, 0.80, 1.50, 3.00, 7.00];

    const bins = new Array(10).fill(0);
    for (const amt of amountsSol) {
      let binned = false;
      for (let i = 0; i < 9; i++) {
        if (amt < quantiles[i]) {
          bins[i]++;
          binned = true;
          break;
        }
      }
      if (!binned) {
        bins[9]++;
      }
    }

    let entropy = 0;
    const total = amountsSol.length;
    for (const count of bins) {
      if (count > 0) {
        const p = count / total;
        entropy -= p * Math.log2(p);
      }
    }

    // Normalize against maximum entropy for 10 bins (log2(10) ≈ 3.32)
    return Math.min(1.0, entropy / Math.log2(10));
  }

  /**
   * Asynchronously registers all buyer wallets of a rugged/failed token in Redis.
   */
  public static async registerRuggedToken(mint: string): Promise<void> {
    try {
      const trades = await Trade.find({ mint, side: 'buy' }).select('wallet').lean();
      if (trades.length === 0) return;

      const wallets = [...new Set(trades.map(t => t.wallet))];
      const redis = QueueManager.getRedisConnection();
      
      const now = Date.now();
      const pipeline = redis.pipeline();

      for (const wallet of wallets) {
        pipeline.zadd('radar:rug_wallets', now, wallet);
      }

      // Evict wallets older than 6 hours (rolling time window to prevent memory footprint issues)
      const sixHoursAgo = now - (6 * 60 * 60 * 1000);
      pipeline.zremrangebyscore('radar:rug_wallets', 0, sixHoursAgo);
      
      await pipeline.exec();
      logger.info(`[MICROSTRUCTURE_ANALYZER] Registered ${wallets.length} rugged wallets in Redis set for token ${mint}`);
    } catch (err: any) {
      logger.error(`[MICROSTRUCTURE_ANALYZER] Failed to register rugged token ${mint}: ${err.message}`);
    }
  }

  /**
   * Calculates the cross-token overlap using the precomputed Redis sorted set.
   * Cost is O(M) where M is the number of buyer wallets of the current token.
   */
  public static async calculateCrossTokenOverlap(buyerWallets: string[]): Promise<number> {
    const uniqueBuyers = [...new Set(buyerWallets)];
    if (uniqueBuyers.length === 0) return 0;

    try {
      const redis = QueueManager.getRedisConnection();
      const pipeline = redis.pipeline();

      for (const wallet of uniqueBuyers) {
        pipeline.zscore('radar:rug_wallets', wallet);
      }

      const results = await pipeline.exec();
      if (!results) return 0;

      let overlapCount = 0;
      for (const res of results) {
        const [err, score] = res;
        if (!err && score !== null) {
          overlapCount++;
        }
      }

      return overlapCount / uniqueBuyers.length;
    } catch (err: any) {
      logger.error(`[MICROSTRUCTURE_ANALYZER] Failed to calculate cross-token overlap: ${err.message}`);
      return 0;
    }
  }
}
