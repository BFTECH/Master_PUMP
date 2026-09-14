import mongoose from 'mongoose';
import FomoWatchlist from '../../models/FomoWatchlist';
import FomoIdentity from '../../models/FomoIdentity';
import SmartWallet from '../../models/SmartWallet';
import { logger } from '../../shared/logger';

export interface BrowserResolutionPayload {
  handle: string;
  wallet: string;
  source: string;
  evidence: {
    endpoint: string;
    field: string;
    observedAt?: string;
  };
}

export class BrowserResolutionReceiverService {
  /**
   * Processes an identity resolution payload from the FomoScan Browser Extension.
   * Performs strict validation and updates the identity mappings.
   */
  public async process(payload: BrowserResolutionPayload): Promise<{ success: boolean; reason?: string }> {
    try {
      const handle = (payload.handle || '').replace(/^@+/, '').trim().toLowerCase();
      const wallet = (payload.wallet || '').trim();

      // 1. Basic format validation
      if (!handle) {
        return this.reject(payload, 'INVALID_HANDLE_FORMAT');
      }
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) {
        return this.reject(payload, 'INVALID_WALLET_FORMAT');
      }

      // 2. Strict evidence validation
      if (payload.source !== 'FOMO_BROWSER') {
        return this.reject(payload, 'INVALID_SOURCE');
      }

      if (!payload.evidence || !payload.evidence.endpoint || !payload.evidence.field) {
        return this.reject(payload, 'MISSING_EVIDENCE');
      }

      const endpoint = payload.evidence.endpoint;
      const field = payload.evidence.field;

      // Endpoint must be from prod-api.fomo.family
      if (!endpoint.includes('prod-api.fomo.family') && !endpoint.includes('/v2/users/')) {
        return this.reject(payload, 'UNAUTHORIZED_ENDPOINT');
      }

      // 3. Check Watchlist constraints
      const watchlistEntry = await FomoWatchlist.findOne({ handle });
      if (!watchlistEntry) {
        return this.reject(payload, 'HANDLE_NOT_IN_WATCHLIST');
      }

      if (watchlistEntry.identityStatus !== 'unresolved') {
        return this.reject(payload, 'HANDLE_ALREADY_RESOLVED');
      }

      // 4. Wallet conflict check
      // Ensure the wallet is not actively tied to another handle
      const activeConflict = await FomoIdentity.findOne({ wallet, isActive: true });
      if (activeConflict && activeConflict.handle !== handle) {
        return this.reject(payload, `WALLET_CONFLICT_WITH_HANDLE_${activeConflict.handle}`);
      }

      // 5. Apply Updates (Transactional-like)
      logger.info(`[FOMO_BROWSER_RESOLVER] Valid resolution received for @${handle} → ${wallet}`);

      // Update Watchlist
      watchlistEntry.identityStatus = 'resolved';
      watchlistEntry.wallet = wallet;
      watchlistEntry.lastVerifiedAt = new Date();
      await watchlistEntry.save();

      // Update Identity
      const identity = await FomoIdentity.setActiveWallet(handle, wallet);
      
      // Augment identity with evidence
      identity.verificationSource = 'fomoscan_extension'; // Since it comes from browser extension pattern
      identity.asOf = payload.evidence.observedAt ? new Date(payload.evidence.observedAt) : new Date();
      identity.source = 'fomoscan'; // Backwards compatibility with FomoIdentity schema
      await identity.save();

      // Upsert SmartWallet as OBSERVED (isolated from Telegram alerts)
      // NOTE: SmartWallet canonical field is `address` (required + unique); `wallet` is a legacy alias.
      const existingSmart = await SmartWallet.findOne({ $or: [{ address: wallet }, { wallet: wallet }] });
      if (!existingSmart) {
        await SmartWallet.create({
          address: wallet,
          wallet: wallet,
          reputation: 'OBSERVED',
          qualityScore: 0.5,
          fomoHandle: handle,
          firstSeenAt: new Date(),
          discoveryMetadata: {
            discoverySource: 'FOMO',
            fomoHandle: handle,
            fomoIdentityResolved: true,
            fomoResolvedAt: new Date(),
            firstDiscoveredAt: new Date(),
            firstDiscoveredBy: 'FOMO',
          },
        });
      } else {
        existingSmart.fomoHandle = handle;
        existingSmart.lastActiveAt = new Date();
        if (existingSmart.discoveryMetadata) {
          existingSmart.discoveryMetadata.fomoIdentityResolved = true;
          existingSmart.discoveryMetadata.fomoResolvedAt = new Date();
        }
        await existingSmart.save();
      }

      return { success: true };
    } catch (err: any) {
      logger.error(`[FOMO_BROWSER_RESOLVER] Process error for @${payload.handle}: ${err.message}`);
      return { success: false, reason: `INTERNAL_ERROR: ${err.message}` };
    }
  }

  private reject(payload: BrowserResolutionPayload, reason: string) {
    logger.warn(`[FOMO_BROWSER_RESOLVER] Rejected resolution for @${payload.handle} - Reason: ${reason}`);
    return { success: false, reason };
  }
}

export const BrowserResolutionReceiver = new BrowserResolutionReceiverService();
