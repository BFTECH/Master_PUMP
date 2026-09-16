import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import FomoIdentity, { FomoTier } from '../../models/FomoIdentity';
import FomoTraderRanking from '../../models/FomoTraderRanking';
import SmartWallet from '../../models/SmartWallet';
import { FomoTrackedWallet } from './types';

class FomoWalletIndexService {
  // 5 minutes (FOMO_INDEX_REFRESH_MS), NOT 60s: each rebuild allocates ~36MB (measured
  // 2026-09-16) and the monitor calls this every 60s, so the old value turned into a
  // ~35MB/min allocation burst that spiked RSS into PM2's max_memory_restart. See the
  // full note in config.ts.
  private refreshIntervalMs = config.fomoIndexRefreshMs;
  private cachedWallets: FomoTrackedWallet[] = [];
  private walletMap = new Map<string, FomoTrackedWallet>();
  private handleMap = new Map<string, FomoTrackedWallet>();
  private lastRefresh = 0;

  private refreshPromise: Promise<FomoTrackedWallet[]> | null = null;

  /**
   * Returns the list of active, verified wallets that the realtime monitor
   * should observe. Optionally filtered by tier.
   *
   * Built dynamically from FomoIdentity + SmartWallet + FomoTraderRanking.
   * NOT a persisted collection — this is a logical index.
   */
  public async getActiveFomoWallets(tier?: FomoTier): Promise<FomoTrackedWallet[]> {
    const now = Date.now();
    // BUG-08 FIX: Cache empty state properly without requiring length > 0
    if (this.lastRefresh > 0 && now - this.lastRefresh < this.refreshIntervalMs) {
      return tier
        ? this.cachedWallets.filter(w => w.tiers.includes(tier))
        : this.cachedWallets;
    }

    if (!this.refreshPromise) {
      this.refreshPromise = this.rebuildIndex().finally(() => {
        this.refreshPromise = null;
      });
    }

    const wallets = await this.refreshPromise;
    return tier
      ? wallets.filter(w => w.tiers.includes(tier))
      : wallets;
  }

  private async rebuildIndex(): Promise<FomoTrackedWallet[]> {
    const now = Date.now();
    try {
      // 1. Get all active identities (verified or discovered — all are monitored)
      //    The 'verified' flag controls alert tier, not monitoring eligibility.
      const identities = await FomoIdentity.find({
        isActive: true,
      }).lean();

      if (identities.length === 0) {
        this.cachedWallets = [];
        this.walletMap.clear();
        this.handleMap.clear();
        this.lastRefresh = now;
        return [];
      }

      const walletAddresses = identities.map(i => i.wallet);

      // 2. Enrich with SmartWallet performance
      const smartWallets = await SmartWallet.find({
        address: { $in: walletAddresses }
      }).lean();

      const perfMap = new Map(
        smartWallets.map(sw => [sw.address, sw])
      );

      // 3. Enrich with latest FomoTraderRanking
      const latestRankings = await FomoTraderRanking.aggregate([
        { $match: { handle: { $in: identities.map(i => i.handle) } } },
        { $sort: { observedAt: -1 } },
        { $group: { _id: '$handle', doc: { $first: '$$ROOT' } } },
      ]);

      const rankMap = new Map(
        latestRankings.map(r => [r._id, r.doc])
      );

      // 4. Build FomoTrackedWallet projections
      const wallets: FomoTrackedWallet[] = identities.map(identity => {
        const perf = perfMap.get(identity.wallet);
        const rank = rankMap.get(identity.handle);

        // Compute tiers
        const tiers: FomoTier[] = identity.tiers && Array.isArray(identity.tiers) ? [...identity.tiers] : [];
        const isSmartMoney = !!(identity.verified && perf && ['ELITE', 'TRUSTED'].includes(perf.reputation));
        if (isSmartMoney && !tiers.includes('SMART_MONEY')) {
          tiers.push('SMART_MONEY');
        }

        return {
          wallet: identity.wallet,
          handle: identity.handle,
          displayName: identity.displayName,
          tiers,
          verified: identity.verified,
          active: identity.isActive,
          verificationSource: (identity as any).verificationSource || 'unknown',
          isSmartMoney,
          fomoRank: rank?.rank,
          fomoRankPeriod: rank?.period,
          fomoFollowers: identity.followers,
          ourPerformance: perf ? {
            realizedPnL: perf.realizedPnL,
            winRate: perf.winRate,
            medianROI: perf.medianROI,
            reputation: perf.reputation,
            qualityScore: perf.qualityScore,
            confidence: perf.confidence,
            roi7d: perf.roi7d,
            roi30d: perf.roi30d,
          } : undefined,
          lastResolvedAt: identity.lastVerifiedAt || identity.lastUpdated || new Date(),
          fomoAsOf: identity.asOf,
        };
      });

      this.cachedWallets = wallets;
      this.walletMap = new Map(wallets.map(w => [w.wallet, w]));
      this.handleMap = new Map(wallets.map(w => [w.handle.toLowerCase(), w]));
      this.lastRefresh = now;
      return wallets;
    } catch (err: any) {
      logger.error(`[FOMO_INDEX] Error building wallet index: ${err.message}`);
      // BUG-08 FIX: Backoff on error (30s) to avoid hammering MongoDB in a loop
      this.lastRefresh = now - this.refreshIntervalMs + 30_000;
      return this.cachedWallets; // Return stale cache on error
    }
  }

  /**
   * Returns just the wallet addresses (string[]) for efficient lookups.
   */
  public async getActiveWalletAddresses(tier?: FomoTier): Promise<string[]> {
    const wallets = await this.getActiveFomoWallets(tier);
    return wallets.map(w => w.wallet);
  }

  /**
   * Force a refresh on next getActiveFomoWallets() call.
   */
  public invalidateCache(): void {
    this.lastRefresh = 0;
  }

  /**
   * Checks if a wallet is currently in the active FOMO index (O(1)).
   */
  public async isFomoWallet(wallet: string): Promise<boolean> {
    await this.getActiveFomoWallets();
    return this.walletMap.has(wallet);
  }

  /**
   * Gets the canonical handle for a given wallet from the index (O(1)).
   */
  public async getCanonicalHandle(wallet: string): Promise<string | undefined> {
    await this.getActiveFomoWallets();
    return this.walletMap.get(wallet)?.handle;
  }

  /**
   * Checks if a handle is currently in the active FOMO index (O(1)).
   */
  public async isFomoHandle(handle: string): Promise<boolean> {
    await this.getActiveFomoWallets();
    return this.handleMap.has(handle.toLowerCase());
  }
}

export const FomoWalletIndex = new FomoWalletIndexService();
