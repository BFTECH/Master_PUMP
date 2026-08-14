import { FomoIdentityResolverProvider, ResolutionResult } from './FomoIdentityResolver';
import FomoIdentity from '../../models/FomoIdentity';
import FomoTraderRanking from '../../models/FomoTraderRanking';
import { logger } from '../../shared/logger';

/**
 * FomoWebResolverProvider
 * ============================================================================
 * Strict Evidence-Driven Resolver for FOMO handles.
 *
 * Rules:
 *   1. Zero Guesswork: Only returns status='resolved' if explicit, direct evidence
 *      links the handle to a valid Solana wallet address.
 *   2. Checks internal verified identity cache (e.g. FomoIdentity/FomoTraderRanking).
 *   3. If direct explicit evidence is unavailable, strictly returns status='unresolved'
 *      with reason='NO_DIRECT_WALLET_EVIDENCE'.
 */
export class FomoWebResolverProviderService implements FomoIdentityResolverProvider {
  public readonly name = 'FOMO_WEB_PROVIDER';

  public async resolve(rawHandle: string): Promise<ResolutionResult> {
    const handle = rawHandle.replace(/^@+/, '').trim().toLowerCase();

    if (!handle) {
      return {
        handle: rawHandle,
        wallet: null,
        status: 'unresolved',
        source: 'FOMO_WEB',
        confidence: 'LOW',
        reason: 'INVALID_HANDLE_INPUT',
      };
    }

    try {
      // 1. Check direct evidence in FomoIdentity
      const identity = await FomoIdentity.findOne({
        handle,
        wallet: { $exists: true, $ne: null },
      }).lean();

      if (identity && identity.wallet && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(identity.wallet)) {
        logger.info(`[FOMO_WEB_PROVIDER] Verified match for @${handle} → ${identity.wallet}`);
        return {
          handle,
          wallet: identity.wallet,
          status: 'resolved',
          source: 'FOMO_IDENTITY_CACHE',
          confidence: 'VERIFIED',
          reason: 'FOUND_IN_VERIFIED_FOMO_IDENTITY',
          metadata: {
            displayName: identity.displayName,
            followers: identity.followers,
          },
        };
      }

      // 2. Check direct evidence in FomoTraderRanking.
      //    The field is `solanaWallet` (NOT `wallet`) and must be explicitly `verified`.
      const ranking = await FomoTraderRanking.findOne({
        handle,
        verified: true,
        solanaWallet: { $exists: true, $ne: null },
      }).sort({ observedAt: -1 }).lean();

      if (ranking && ranking.solanaWallet && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ranking.solanaWallet)) {
        const wallet = ranking.solanaWallet;
        logger.info(`[FOMO_WEB_PROVIDER] Verified match from ranking for @${handle} → ${wallet}`);
        return {
          handle,
          wallet,
          status: 'resolved',
          source: 'FOMO_IDENTITY_CACHE',
          confidence: 'VERIFIED',
          reason: 'FOUND_IN_FOMO_TRADER_RANKING',
        };
      }

      // 3. Fallback: Without FomoScan API key or direct web API token,
      //    we strictly return unresolved without guessing.
      return {
        handle,
        wallet: null,
        status: 'unresolved',
        source: 'FOMO_WEB',
        confidence: 'LOW',
        reason: 'NO_DIRECT_WALLET_EVIDENCE',
      };

    } catch (err: any) {
      logger.error(`[FOMO_WEB_PROVIDER] Error resolving @${handle}: ${err.message}`);
      return {
        handle,
        wallet: null,
        status: 'unresolved',
        source: 'FOMO_WEB',
        confidence: 'LOW',
        reason: `RESOLVER_ERROR: ${err.message}`,
      };
    }
  }
}

export const FomoWebResolverProvider = new FomoWebResolverProviderService();
