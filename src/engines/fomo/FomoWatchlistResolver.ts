import { logger } from '../../shared/logger';
import FomoWatchlist from '../../models/FomoWatchlist';
import FomoIdentity from '../../models/FomoIdentity';
import SmartWallet from '../../models/SmartWallet';
import { FomoScanClient } from '../smartMoney/FomoScanClient';

export interface ResolutionStats {
  totalUnresolved: number;
  resolvedCount: number;
  notFoundCount: number;
  errorCount: number;
}

class FomoWatchlistResolverService {
  private isRunning = false;

  /**
   * Resolves all 'unresolved' entries in FomoWatchlist using FomoScanClient.
   * Updates FomoWatchlist, FomoIdentity, and creates SmartWallet entries.
   */
  public async resolveUnresolvedWatchlist(): Promise<ResolutionStats> {
    if (this.isRunning) {
      logger.warn('[FOMO_RESOLVER] Resolution cycle already in progress. Skipping.');
      return { totalUnresolved: 0, resolvedCount: 0, notFoundCount: 0, errorCount: 0 };
    }

    this.isRunning = true;
    const stats: ResolutionStats = {
      totalUnresolved: 0,
      resolvedCount: 0,
      notFoundCount: 0,
      errorCount: 0,
    };

    try {
      // 1. Fetch all unresolved entries
      const unresolvedEntries = await FomoWatchlist.find({
        identityStatus: 'unresolved',
        enabled: true,
        handle: { $exists: true, $ne: null },
      }).lean();

      stats.totalUnresolved = unresolvedEntries.length;

      if (stats.totalUnresolved === 0) {
        logger.info('[FOMO_RESOLVER] No unresolved handles found in FomoWatchlist.');
        return stats;
      }

      logger.info(`[FOMO_RESOLVER] Found ${stats.totalUnresolved} unresolved handles. Resolving via FomoScanClient...`);

      // 2. Batch in chunks of 50 to respect API payload limits
      const BATCH_SIZE = 50;
      for (let i = 0; i < unresolvedEntries.length; i += BATCH_SIZE) {
        const chunk = unresolvedEntries.slice(i, i + BATCH_SIZE);
        const items = chunk
          .filter(e => e.handle)
          .map(e => ({ handle: e.handle! }));

        if (items.length === 0) continue;

        logger.info(`[FOMO_RESOLVER] Processing batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(unresolvedEntries.length / BATCH_SIZE)} (${items.length} items)...`);

        const results = await FomoScanClient.resolveBatch(items);

        if (!results || results.length === 0) {
          logger.warn('[FOMO_RESOLVER] FomoScanClient returned empty results for batch.');
          stats.errorCount += items.length;
          continue;
        }

        // Map results back to handles
        for (const res of results) {
          const inputHandle = res.input?.handle;
          if (!inputHandle) continue;

          const normalizedHandle = inputHandle.toLowerCase().replace(/^@/, '');

          if (res.status === 'observed' && res.identity && res.identity.wallets?.solana) {
            const solanaWallet = res.identity.wallets.solana;

            try {
              // A. Update FomoWatchlist
              await FomoWatchlist.findOneAndUpdate(
                { handle: normalizedHandle },
                {
                  $set: {
                    wallet: solanaWallet,
                    identityStatus: 'resolved',
                    lastVerifiedAt: new Date(),
                  },
                }
              );

              // B. Upsert into FomoIdentity
              const identity = await FomoIdentity.setActiveWallet(normalizedHandle, solanaWallet);
              if (res.identity.displayName) identity.displayName = res.identity.displayName;
              if (res.identity.avatar) identity.avatar = res.identity.avatar;
              if (res.identity.followers != null) identity.followers = res.identity.followers;
              if (res.identity.following != null) identity.following = res.identity.following;
              identity.source = 'fomoscan';
              identity.verificationSource = 'fomoscan_api';
              await identity.save();

              // C. Ensure SmartWallet entry exists for monitoring & tracking
              await SmartWallet.findOneAndUpdate(
                { address: solanaWallet },
                {
                  $set: {
                    fomoHandle: normalizedHandle,
                    lastActiveAt: new Date(),
                  },
                  $setOnInsert: {
                    address: solanaWallet,
                    firstSeenAt: new Date(),
                    reputation: 'OBSERVED',
                    qualityScore: 0.5,
                  },
                },
                { upsert: true }
              );

              stats.resolvedCount++;
              logger.info(`[FOMO_RESOLVER] ✅ Resolved @${normalizedHandle} → ${solanaWallet}`);
            } catch (err: any) {
              stats.errorCount++;
              logger.error(`[FOMO_RESOLVER] Error updating DB for @${normalizedHandle}: ${err.message}`);
            }
          } else {
            // Not observed by FomoScan yet
            stats.notFoundCount++;
            logger.debug(`[FOMO_RESOLVER] ⚪ @${normalizedHandle} not observed in FomoScan yet.`);
          }
        }
      }

      logger.info(
        `[FOMO_RESOLVER] Completed cycle. Total=${stats.totalUnresolved}, ` +
        `Resolved=${stats.resolvedCount}, NotFound=${stats.notFoundCount}, Errors=${stats.errorCount}`
      );
    } catch (err: any) {
      logger.error(`[FOMO_RESOLVER] Fatal error in resolution cycle: ${err.message}`);
    } finally {
      this.isRunning = false;
    }

    return stats;
  }
}

export const fomoWatchlistResolver = new FomoWatchlistResolverService();
export default fomoWatchlistResolver;
