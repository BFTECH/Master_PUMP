import { logger } from '../../shared/logger';
import FomoWatchlist from '../../models/FomoWatchlist';
import FomoIdentity from '../../models/FomoIdentity';
import SmartWallet from '../../models/SmartWallet';
import { FomoIdentityResolverProvider, ResolutionResult } from './FomoIdentityResolver';
import { FomoWebResolverProvider } from './FomoWebResolverProvider';

export interface WatchlistResolverReport {
  totalHandles: number;
  resolved: number;
  notFound: number;
  ambiguous: number;
  errors: number;
  sources: Record<string, number>;
  smartWalletsCreated: number;
  duplicatesDetected: number;
  failedHandles: Array<{ handle: string; reason: string }>;
}

export class FomoWatchlistResolverService {
  private providers: FomoIdentityResolverProvider[] = [FomoWebResolverProvider];

  public registerProvider(provider: FomoIdentityResolverProvider) {
    this.providers.push(provider);
  }

  /**
   * Run resolution cycle on unresolved handles in FomoWatchlist.
   */
  public async executeResolution(
    handlesToProcess?: string[]
  ): Promise<WatchlistResolverReport> {
    const report: WatchlistResolverReport = {
      totalHandles: 0,
      resolved: 0,
      notFound: 0,
      ambiguous: 0,
      errors: 0,
      sources: {},
      smartWalletsCreated: 0,
      duplicatesDetected: 0,
      failedHandles: [],
    };

    try {
      // 1. Fetch target unresolved entries
      const query: Record<string, any> = { enabled: true };

      if (handlesToProcess && handlesToProcess.length > 0) {
        const normalizedList = handlesToProcess.map(h => h.replace(/^@+/, '').trim().toLowerCase());
        query.handle = { $in: normalizedList };
      } else {
        query.identityStatus = 'unresolved';
      }

      const entries = await FomoWatchlist.find(query).lean();
      report.totalHandles = entries.length;

      logger.info(`[WATCHLIST_RESOLVER] Processing ${report.totalHandles} handles...`);

      for (const entry of entries) {
        if (!entry.handle) continue;
        const handle = entry.handle.toLowerCase();

        let resolution: ResolutionResult | null = null;

        // Try registered providers in order
        for (const provider of this.providers) {
          try {
            const res = await provider.resolve(handle);
            if (res.status === 'resolved' && res.wallet) {
              resolution = res;
              break;
            } else if (res.reason) {
              resolution = res;
            }
          } catch (err: any) {
            logger.error(`[WATCHLIST_RESOLVER] Provider ${provider.name} failed for @${handle}: ${err.message}`);
          }
        }

        if (!resolution || resolution.status === 'unresolved' || !resolution.wallet) {
          report.notFound++;
          const reason = resolution?.reason || 'NO_DIRECT_WALLET_EVIDENCE';
          report.failedHandles.push({ handle: `@${handle}`, reason });

          // Update watchlist metadata without breaking identityStatus enum
          await FomoWatchlist.updateOne(
            { handle },
            {
              $set: {
                identityStatus: 'unresolved',
                'metadata.notes': reason,
              },
            }
          );
          continue;
        }

        // ── 2. Deduplication & Ambiguity Check ──────────────────────────────
        const solanaWallet = resolution.wallet.trim();

        const conflictingEntry = await FomoWatchlist.findOne({
          wallet: solanaWallet,
          handle: { $ne: handle },
        }).lean();

        if (conflictingEntry) {
          report.ambiguous++;
          report.duplicatesDetected++;
          const reason = `AMBIGUOUS_IDENTITY: Wallet ${solanaWallet} is already linked to @${conflictingEntry.handle}`;
          logger.warn(`[WATCHLIST_RESOLVER] ${reason}`);
          report.failedHandles.push({ handle: `@${handle}`, reason });

          await FomoWatchlist.updateOne(
            { handle },
            {
              $set: {
                identityStatus: 'unresolved',
                'metadata.notes': reason,
              },
            }
          );
          continue;
        }

        // ── 3. Persist Resolution Safely ────────────────────────────────────

        // A. Update FomoWatchlist
        await FomoWatchlist.updateOne(
          { handle },
          {
            $set: {
              wallet: solanaWallet,
              identityStatus: 'resolved',
              lastVerifiedAt: new Date(),
              'metadata.fomoProfileUrl': `https://fomo.family/profile/${handle}`,
              'metadata.notes': `Resolved via ${resolution.source} (${resolution.confidence})`,
            },
          }
        );

        // B. Update FomoIdentity (Set Active Wallet)
        const identity = await FomoIdentity.setActiveWallet(handle, solanaWallet);
        identity.source = resolution.source === 'FOMOSCAN_API' ? 'fomoscan' : 'manual';
        identity.verificationSource = resolution.confidence === 'VERIFIED' ? 'fomoscan_api' : 'manual';
        await identity.save();

        // C. Upsert SmartWallet strictly as OBSERVED (Rule 2: Never auto ELITE)
        const existingSmart = await SmartWallet.findOne({ address: solanaWallet });
        if (!existingSmart) {
          report.smartWalletsCreated++;
          await SmartWallet.create({
            address: solanaWallet,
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
          if (existingSmart.discoveryMetadata) {
            existingSmart.discoveryMetadata.fomoIdentityResolved = true;
            existingSmart.discoveryMetadata.fomoResolvedAt = new Date();
          }
          await existingSmart.save();
        }

        report.resolved++;
        const src = resolution.source;
        report.sources[src] = (report.sources[src] || 0) + 1;
        logger.info(`[WATCHLIST_RESOLVER] ✅ Successfully resolved @${handle} → ${solanaWallet} (${src})`);
      }

    } catch (err: any) {
      logger.error(`[WATCHLIST_RESOLVER] Fatal execution error: ${err.message}`);
      report.errors++;
    }

    return report;
  }
}

export const fomoWatchlistResolverService = new FomoWatchlistResolverService();
