import { logger } from '../../shared/logger';
import SmartWallet from '../../models/SmartWallet';
import { ISmartMoneyDiscoverySource } from './ISmartMoneyDiscoverySource';

export class FomoDiscoverySourceService implements ISmartMoneyDiscoverySource {
  public start() {
    logger.info('[FOMO_DISCOVERY] Ingress adapter started. Ready to receive candidates.');
  }

  public stop() {
    logger.info('[FOMO_DISCOVERY] Ingress adapter stopped.');
  }

  /**
   * Used to inject a Fomo-discovered wallet into the on-chain system.
   * If the wallet already exists, it updates the attribution to BOTH.
   */
  public async registerFomoCandidate(walletAddress: string, handle?: string) {
    try {
      const existingWallet = await SmartWallet.findOne({ address: walletAddress });
      const now = new Date();
      
      if (existingWallet) {
        // Already known to our system. Update attribution if needed.
        if (!existingWallet.discoveryMetadata) {
            existingWallet.discoveryMetadata = {
                discoverySource: 'FOMO',
                firstDiscoveredBy: 'FOMO',
                firstDiscoveredAt: now,
                fomoIdentityResolved: true,
                fomoResolvedAt: now,
                fomoHandle: handle,
                discoveryEvents: []
            };
        }

        const md = existingWallet.discoveryMetadata;
        
        // If it was discovered ONCHAIN first, the source is now BOTH
        if (md.firstDiscoveredBy === 'ONCHAIN') {
            md.discoverySource = 'BOTH';
        }
        
        md.fomoIdentityResolved = true;
        md.fomoResolvedAt = now;
        if (handle) {
            md.fomoHandle = handle;
            existingWallet.fomoHandle = handle; // Legacy field sync
        }
        
        md.discoveryEvents?.push({ source: 'FOMO', timestamp: now, handle });

        await existingWallet.save();
        logger.info(`[FOMO_DISCOVERY] Wallet ${walletAddress} registered as BOTH (was ${md.firstDiscoveredBy})`);
      } else {
        // Completely new wallet discovered by Fomo
        await SmartWallet.create({
          address: walletAddress,
          reputation: 'OBSERVED', // Needs on-chain validation to move up
          firstSeenAt: now,
          lastActiveAt: now,
          fomoHandle: handle, // Legacy field
          fomoClassification: 'FOMO_SMART_MONEY',
          discoveryMetadata: {
            discoverySource: 'FOMO',
            firstDiscoveredBy: 'FOMO',
            firstDiscoveredAt: now,
            fomoIdentityResolved: true,
            fomoResolvedAt: now,
            fomoHandle: handle,
            discoveryEvents: [{ source: 'FOMO', timestamp: now, handle }]
          }
        });
        logger.info(`[FOMO_DISCOVERY] New Wallet ${walletAddress} registered by FOMO.`);
      }
    } catch (err: any) {
      logger.error(`[FOMO_DISCOVERY] Error registering candidate ${walletAddress}: ${err.message}`);
    }
  }
}

export const FomoDiscoverySource = new FomoDiscoverySourceService();
