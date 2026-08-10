import { logger } from '../../shared/logger';
import { FomoScanClient } from './FomoScanClient';
import SmartWallet from '../../models/SmartWallet';

class FomoEnrichmentBatcher {
  private queue: string[] = [];
  private isProcessing = false;
  private readonly MAX_BATCH_SIZE = 100;
  private readonly FLUSH_INTERVAL_MS = 5000; // 5 seconds
  private timer: NodeJS.Timeout | null = null;

  constructor() {
    this.start();
  }

  public enqueueWallet(address: string) {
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

    // Take up to MAX_BATCH_SIZE
    const batch = this.queue.splice(0, this.MAX_BATCH_SIZE);
    
    try {
      const items = batch.map(address => ({ chain: 'solana' as const, address }));
      logger.info(`[FOMO_ENRICHMENT] Flushing batch of ${items.length} wallets for FomoScan resolution...`);
      
      const results = await FomoScanClient.resolveBatch(items);
      
      if (results && results.length > 0) {
        let updatedCount = 0;
        
        for (const res of results) {
          if (res.status === 'observed' && res.identity && res.input.address) {
            const address = res.input.address;
            const fomoData = res.identity;
            
            // Only update wallets that have the identity
            await SmartWallet.updateOne(
              { address },
              {
                $set: {
                  fomoHandle: fomoData.handle,
                  fomoDisplayName: fomoData.displayName,
                  fomoFollowers: fomoData.followers,
                  fomoFollowing: fomoData.following,
                  fomoAvatar: fomoData.avatar,
                  fomoAsOf: new Date(),
                  lastFomoCheckAt: new Date()
                }
              }
            );
            
            // Trigger re-evaluation of classification
            const { WalletReputationEngine } = await import('./WalletReputation');
            await WalletReputationEngine.evaluateReputation(address);
            
            updatedCount++;
          } else if (res.status === 'not_observed' && res.input.address) {
            // Update cooldown to prevent immediate requerying
            await SmartWallet.updateOne(
              { address: res.input.address },
              { $set: { lastFomoCheckAt: new Date() } }
            );
          }
        }
        
        logger.info(`[FOMO_ENRICHMENT] Successfully resolved and enriched ${updatedCount}/${items.length} wallets from FomoScan.`);
      }
    } catch (err: any) {
      logger.error(`[FOMO_ENRICHMENT] Batch flush failed: ${err.message}`);
      // Re-enqueue the batch if it failed due to a transient error (Optional, but could lead to loop if FomoScan is down)
      // Since FomoScan is optional, we drop the batch to avoid memory leaks. They can be queried again later.
    } finally {
      this.isProcessing = false;
    }
  }
}

export const FomoEnrichmentService = new FomoEnrichmentBatcher();
