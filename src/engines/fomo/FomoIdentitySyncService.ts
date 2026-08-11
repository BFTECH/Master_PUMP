import { logger } from '../../shared/logger';
import FomoIdentity from '../../models/FomoIdentity';
import SmartWallet from '../../models/SmartWallet';

class FomoIdentitySyncService {
  /**
   * Sync a FomoIdentity record → SmartWallet operational projection.
   *
   * DIRECTION: FomoIdentity → SmartWallet ONLY.
   * SmartWallet NEVER writes back to FomoIdentity.
   *
   * If divergence is detected, FomoIdentity (canonical) WINS.
   */
  public async syncIdentityToSmartWallet(handle: string, wallet: string): Promise<void> {
    try {
      // Get canonical identity
      const identity = await FomoIdentity.findOne({
        handle: handle.toLowerCase().replace(/^@/, ''),
        wallet,
        isActive: true,
        verified: true,
      });

      if (!identity) {
        logger.warn(`[FOMO_SYNC] No active verified identity for ${handle}→${wallet}. Skipping sync.`);
        return;
      }

      // Find or create SmartWallet
      let smartWallet = await SmartWallet.findOne({ address: wallet });

      if (!smartWallet) {
        // This FOMO trader hasn't been observed on-chain yet.
        // Create a minimal SmartWallet record so the monitor can track them.
        smartWallet = new SmartWallet({
          address: wallet,
          chain: 'solana',
          reputation: 'OBSERVED',
          firstSeenAt: new Date(),
          lastActiveAt: new Date(),
        });
        logger.info(`[FOMO_SYNC] Creating minimal SmartWallet for FOMO trader ${handle}`);
      }

      // Sync FOMO identity fields → SmartWallet (one-way projection)
      smartWallet.fomoHandle = identity.handle;
      smartWallet.fomoDisplayName = identity.displayName;
      smartWallet.fomoFollowers = identity.followers;
      smartWallet.fomoFollowing = identity.following;
      smartWallet.fomoAvatar = identity.avatar;
      smartWallet.fomoAsOf = identity.asOf;

      // Update discovery metadata
      if (!smartWallet.discoveryMetadata) {
        smartWallet.discoveryMetadata = {
          discoverySource: 'FOMO',
          firstDiscoveredAt: new Date(),
          firstDiscoveredBy: 'FOMO',
        };
      }

      smartWallet.discoveryMetadata.fomoHandle = identity.handle;
      smartWallet.discoveryMetadata.fomoIdentityResolved = true;
      smartWallet.discoveryMetadata.fomoResolvedAt = new Date();

      // Mark as BOTH if also discovered on-chain
      if (smartWallet.discoveryMetadata.firstDiscoveredBy === 'ONCHAIN') {
        smartWallet.discoveryMetadata.discoverySource = 'BOTH';
      }

      // Add discovery event
      if (!smartWallet.discoveryMetadata.discoveryEvents) {
        smartWallet.discoveryMetadata.discoveryEvents = [];
      }

      const alreadyRecorded = smartWallet.discoveryMetadata.discoveryEvents.some(
        e => e.source === 'FOMO' && e.handle === identity.handle
      );

      if (!alreadyRecorded) {
        smartWallet.discoveryMetadata.discoveryEvents.push({
          source: 'FOMO',
          timestamp: new Date(),
          handle: identity.handle,
        });
      }

      // Update fomoClassification based on current state
      const isOnChainSmart = ['ELITE', 'TRUSTED'].includes(smartWallet.reputation);
      const hasFomoIdentity = !!smartWallet.fomoHandle;

      if (isOnChainSmart && hasFomoIdentity) {
        smartWallet.fomoClassification = 'FOMO_SMART_MONEY';
      } else if (isOnChainSmart && !hasFomoIdentity) {
        smartWallet.fomoClassification = 'HIDDEN_SMART_MONEY';
      } else if (!isOnChainSmart && hasFomoIdentity) {
        smartWallet.fomoClassification = 'FOMO_POPULAR';
      }

      await smartWallet.save();
      logger.info(`[FOMO_SYNC] Synced ${handle} → ${wallet} (classification: ${smartWallet.fomoClassification})`);

    } catch (err: any) {
      logger.error(`[FOMO_SYNC] Error syncing ${handle}→${wallet}: ${err.message}`);
    }
  }

  /**
   * Batch sync multiple identities. Used after bulk resolutions.
   */
  public async syncBatch(identities: Array<{ handle: string; wallet: string }>): Promise<void> {
    logger.info(`[FOMO_SYNC] Batch syncing ${identities.length} identities...`);
    let synced = 0;
    let failed = 0;

    for (const { handle, wallet } of identities) {
      try {
        await this.syncIdentityToSmartWallet(handle, wallet);
        synced++;
      } catch {
        failed++;
      }
    }

    logger.info(`[FOMO_SYNC] Batch complete: ${synced} synced, ${failed} failed`);
  }

  /**
   * Validate consistency: check for any FomoIdentity→SmartWallet divergence.
   * Returns handles that need re-syncing.
   */
  public async findDivergences(): Promise<string[]> {
    const diverged: string[] = [];

    const identities = await FomoIdentity.find({ verified: true, isActive: true }).lean();

    for (const id of identities) {
      const sw = await SmartWallet.findOne({ address: id.wallet }).lean();
      if (!sw) continue;

      if (sw.fomoHandle !== id.handle) {
        logger.warn(
          `[FOMO_SYNC] DIVERGENCE: FomoIdentity ${id.handle}→${id.wallet} ` +
          `but SmartWallet has handle=${sw.fomoHandle}`
        );
        diverged.push(id.handle);
      }
    }

    return diverged;
  }
}

export const FomoIdentitySync = new FomoIdentitySyncService();
