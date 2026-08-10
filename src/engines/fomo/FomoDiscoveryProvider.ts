import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { CacheManager } from '../../shared/cache';
import { FomoScanClient } from '../smartMoney/FomoScanClient';
import FomoIdentity, { IFomoIdentity } from '../../models/FomoIdentity';

export class FomoDiscoveryProviderService {
  private readonly CACHE_TTL_SECONDS = 3600; // 1 hour

  /**
   * Resolves and enriches a wallet identity using FomoScan (if enabled).
   * Safe to call in hot paths because it uses Redis/Memory cache and doesn't block indefinitely.
   * If Fomo is disabled or unavailable, returns null gracefully.
   */
  public async resolveIdentity(wallet: string): Promise<IFomoIdentity | null> {
    if (!config.fomoDiscoveryEnabled) return null;

    const cacheKey = `fomo:identity:${wallet}`;

    try {
      // 1. Check Cache
      const cached = CacheManager.fomoIdentityCache.get(cacheKey);
      if (cached) {
        if (cached === 'NOT_FOUND') return null; // Negative caching
        return typeof cached === 'string' ? JSON.parse(cached) : cached;
      }

      // 2. Check Database (in case cache was cleared but DB has it recent)
      let dbIdentity = await FomoIdentity.findOne({ wallet }).lean();
      
      const oneHourAgo = new Date(Date.now() - this.CACHE_TTL_SECONDS * 1000);
      if (dbIdentity && dbIdentity.lastUpdated > oneHourAgo) {
        CacheManager.fomoIdentityCache.set(cacheKey, dbIdentity);
        return (dbIdentity as unknown) as IFomoIdentity;
      }

      // 3. Fallback to API Enrichment (Sync but with timeout in FomoScanClient)
      const result = await FomoScanClient.getIdentityByWallet(wallet);
      
      if (result && result.identity) {
        const { handle, displayName, avatar, followers, following } = result.identity;
        
        // Upsert into FomoIdentity collection
        const updated = await FomoIdentity.findOneAndUpdate(
          { wallet },
          {
            $set: {
              handle,
              displayName,
              avatar,
              followers,
              following,
              source: 'fomoscan',
              lastUpdated: new Date()
            },
            $setOnInsert: {
              discoveredAt: new Date()
            }
          },
          { upsert: true, new: true }
        );

        CacheManager.fomoIdentityCache.set(cacheKey, updated);
        return updated;
      } else {
        // Cache the negative result to prevent hammering the API for unknown wallets
        CacheManager.fomoIdentityCache.set(cacheKey, 'NOT_FOUND');
        return dbIdentity ? ((dbIdentity as unknown) as IFomoIdentity) : null;
      }

    } catch (error: any) {
      logger.error(`[FOMO_DISCOVERY] Error resolving identity for ${wallet}: ${error.message}`);
      return null;
    }
  }
}

export const FomoDiscoveryProvider = new FomoDiscoveryProviderService();
