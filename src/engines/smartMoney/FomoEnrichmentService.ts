import { logger } from '../../shared/logger';
import { FomoScanClient } from './FomoScanClient';
import SmartWallet from '../../models/SmartWallet';
import WalletProfile from '../../models/WalletProfile';
import { CacheManager } from '../../shared/cache';

interface FomoEnrichmentPolicy {
  enabled: boolean;
  minCandidateQuality: number;
  cacheTtlSeconds: number;
  enrichOnlyCandidates: boolean;
}

const POLICY: FomoEnrichmentPolicy = {
  enabled: process.env.FOMO_DISCOVERY_ENABLED !== 'false',
  minCandidateQuality: 20, // Example: only enrich wallets that are starting to show some quality
  cacheTtlSeconds: 3600, // 1 hour
  enrichOnlyCandidates: true,
};

class FomoEnrichmentBatcher {
  private queue: string[] = [];
  private isProcessing = false;
  private readonly MAX_BATCH_SIZE = 100;
  private readonly FLUSH_INTERVAL_MS = 5000;
  private timer: NodeJS.Timeout | null = null;

  constructor() {
    if (POLICY.enabled) {
      this.start();
    }
  }

  public enqueueWallet(address: string) {
    if (!POLICY.enabled) return;
    if (!this.queue.includes(address)) {
      this.queue.push(address);
    }
    
    if (this.queue.length >= this.MAX_BATCH_SIZE && !this.isProcessing) {
      this.flush();
    }
  }

  private start() {
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (!this.isProcessing && this.queue.length > 0) {
          this.flush();
        }
      }, this.FLUSH_INTERVAL_MS);
    }
  }

  public stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async flush() {
    if (this.queue.length === 0) return;
    this.isProcessing = true;

    const batch = this.queue.splice(0, this.MAX_BATCH_SIZE);
    let apiLookupCount = 0;
    
    try {
      const itemsToFetch: Array<{ chain: 'solana' | 'evm', address: string }> = [];

      for (const address of batch) {
        // 1. Check Policy
        if (POLICY.enrichOnlyCandidates) {
          // Check if wallet has enough quality to warrant a Fomo lookup
          const profile = await WalletProfile.findOne({ wallet: address }, { qualityScore: 1 }).lean();
          const quality = (profile?.qualityScore || 0) * 100;
          if (quality < POLICY.minCandidateQuality) {
            continue; // Skip this wallet
          }
        }

        // 2. Check Cache
        const cacheKey = `fomo:identity:${address}`;
        const cached = CacheManager.fomoIdentityCache.get(cacheKey);
        
        if (cached) {
            // Metrics
            logger.debug(`[FOMO_ENRICHMENT] metric=fomo.cache.hit wallet=${address}`);
            continue; // Already processed recently
        }
        
        logger.debug(`[FOMO_ENRICHMENT] metric=fomo.cache.miss wallet=${address}`);
        itemsToFetch.push({ chain: 'solana', address });
      }

      if (itemsToFetch.length === 0) {
        this.isProcessing = false;
        return;
      }

      apiLookupCount = itemsToFetch.length;
      logger.info(`[FOMO_ENRICHMENT] metric=fomo.lookup.total count=${apiLookupCount} | Flushing batch for FomoScan resolution...`);
      
      const startTime = Date.now();
      const results = await FomoScanClient.resolveBatch(itemsToFetch);
      const latency = Date.now() - startTime;
      
      logger.info(`[FOMO_ENRICHMENT] metric=fomo.latency_ms value=${latency}`);
      
      if (results && results.length > 0) {
        let updatedCount = 0;
        let notFoundCount = 0;
        
        for (const res of results) {
          const address = res.input.address;
          if (!address) continue;
          
          const cacheKey = `fomo:identity:${address}`;

          if (res.status === 'observed' && res.identity) {
            const fomoData = res.identity;
            
            // 3. Update Attribution in SmartWallet
            const existingWallet = await SmartWallet.findOne({ address });
            if (existingWallet) {
              const now = new Date();
              if (!existingWallet.discoveryMetadata) {
                  existingWallet.discoveryMetadata = {
                      discoverySource: 'ONCHAIN',
                      firstDiscoveredBy: 'ONCHAIN',
                      firstDiscoveredAt: existingWallet.firstSeenAt || now,
                      fomoIdentityResolved: false,
                  };
              }
              
              const md = existingWallet.discoveryMetadata;
              md.fomoIdentityResolved = true;
              md.fomoResolvedAt = now;
              md.fomoHandle = fomoData.handle;
              
              existingWallet.fomoHandle = fomoData.handle; // Legacy
              
              await existingWallet.save();
            }

            // Also update WalletProfile so the metric is synchronized
            const existingProfile = await WalletProfile.findOne({ wallet: address });
            if (existingProfile) {
                const now = new Date();
                if (!existingProfile.discoveryMetadata) {
                    existingProfile.discoveryMetadata = {
                        discoverySource: 'ONCHAIN',
                        firstDiscoveredBy: 'ONCHAIN',
                        firstDiscoveredAt: existingProfile.firstSeenAt || now,
                        fomoIdentityResolved: false,
                    };
                }
                const md = existingProfile.discoveryMetadata;
                md.fomoIdentityResolved = true;
                md.fomoResolvedAt = now;
                md.fomoHandle = fomoData.handle;
                await existingProfile.save();
            }

            // Trigger re-evaluation of classification
            const { WalletReputationEngine } = await import('./WalletReputation');
            await WalletReputationEngine.evaluateReputation(address);
            
            CacheManager.fomoIdentityCache.set(cacheKey, fomoData);
            updatedCount++;
          } else if (res.status === 'not_observed') {
            // Negative cache
            CacheManager.fomoIdentityCache.set(cacheKey, 'NOT_FOUND');
            notFoundCount++;
          }
        }
        
        logger.info(`[FOMO_ENRICHMENT] metric=fomo.lookup.success count=${updatedCount}`);
        logger.info(`[FOMO_ENRICHMENT] metric=fomo.lookup.not_found count=${notFoundCount}`);
      }
    } catch (err: any) {
      if (err.message?.includes('Rate limited') || err.message?.includes('429')) {
        logger.warn(`[FOMO_ENRICHMENT] metric=fomo.lookup.rate_limited count=${apiLookupCount}`);
      } else {
        logger.error(`[FOMO_ENRICHMENT] metric=fomo.lookup.error message="${err.message}"`);
      }
    } finally {
      this.isProcessing = false;
    }
  }
}

export const FomoEnrichmentService = new FomoEnrichmentBatcher();
