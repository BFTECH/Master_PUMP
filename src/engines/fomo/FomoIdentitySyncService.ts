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
  public async syncIdentityToSmartWallet(handle: string, wallet: string): Promise<boolean> {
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
        return false;
      }

      // Find or create SmartWallet
      let smartWallet = await SmartWallet.findOne({ address: wallet });

      if (!smartWallet) {
        // This FOMO trader hasn't been observed on-chain yet.
        // Create a minimal SmartWallet record so the monitor can track them.
        // NOTE: `wallet` alias MUST mirror `address`: the legacy unique index
        // wallet_1 on this collection indexes missing/null values, so a doc
        // without `wallet` would collide (E11000 dup key {wallet: null}).
        smartWallet = new SmartWallet({
          address: wallet,
          wallet,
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
      return true;

    } catch (err: any) {
      logger.error(`[FOMO_SYNC] Error syncing ${handle}→${wallet}: ${err.message}`);
      return false;
    }
  }

  /**
   * Sync every active+verified identity into the SmartWallet collection so the
   * reputation engine and the top-20 auto-calibration can SEE them.
   *
   * WHY: wallets only appear on top lists when a SmartWallet doc exists with a
   * fomoHandle. Identities resolved after the one-time backfill never got a doc,
   * so strong traders (e.g. 115 live wins) were invisible to the top-20.
   *
   * Only wallets that NEED sync are touched each run (no doc, or doc not linked
   * to this handle) — FomoIdentity is canonical, so it wins on conflict.
   */
  public async syncActiveVerifiedIdentities(): Promise<{
    total: number;
    toSync: number;
    synced: number;
    failed: number;
  }> {
    const identities = await FomoIdentity.find({ isActive: true, verified: true })
      .select('handle wallet followers lastUpdated')
      .lean();

    // Existing SmartWallet docs (address → doc), to only sync the gap.
    const docs = await SmartWallet.find({}).select('address fomoHandle').lean();
    const docByWallet = new Map((docs as any[]).map((d) => [d.address, d]));

    const norm = (h: string) => String(h).toLowerCase().replace(/^@+/, '').trim();

    // One wallet can be claimed by several active handles (a rename, or a shared
    // wallet seen under two usernames). Attribute the SmartWallet to the handle
    // FOMO is CURRENTLY resolving — freshest lastUpdated — never to a stale
    // identity that was resolved hours/days ago: that one is not the trader the
    // scraper is crawling today, and linking the doc to it would make the real
    // handle invisible to top lists. Followers break ties; handle is the final
    // deterministic tiebreak.
    const isMoreCanonical = (a: any, b: any): boolean => {
      const aT = new Date(a.lastUpdated || 0).getTime();
      const bT = new Date(b.lastUpdated || 0).getTime();
      if (aT !== bT) return aT > bT;
      const aF = a.followers || 0;
      const bF = b.followers || 0;
      if (aF !== bF) return aF > bF;
      return norm(a.handle) < norm(b.handle);
    };

    // Group ALL active identities by wallet first: when two handles claim the
    // same wallet, the canonical pick must compare every identity of that wallet
    // — a per-row needsSync check would let a stale handle kick out the fresh
    // one (stale sees the doc attributed to fresh → overwrites; fresh sees it
    // already matches → skips). Canonical order never depends on doc state.
    const byWallet = new Map<string, any[]>();
    for (const id of identities as any[]) {
      const w = String(id.wallet);
      if (!byWallet.has(w)) byWallet.set(w, []);
      byWallet.get(w)!.push(id);
    }

    const walletToIdentity = new Map<string, any>();
    for (const [wallet, ids] of byWallet) {
      let best = ids[0];
      for (const id of ids.slice(1)) {
        if (isMoreCanonical(id, best)) best = id;
      }
      const existing = docByWallet.get(wallet);
      const existingHandle = existing ? norm(existing.fomoHandle || '') : '';
      const needsSync = !existing || !existingHandle || existingHandle !== norm(best.handle);
      if (needsSync) walletToIdentity.set(wallet, best);
    }

    let synced = 0;
    let failed = 0;
    for (const id of walletToIdentity.values()) {
      const ok = await this.syncIdentityToSmartWallet(id.handle, id.wallet);
      if (ok) synced++;
      else failed++;
    }

    logger.info(
      `[FOMO_SYNC] Active-identity sync: ${identities.length} active verified, ` +
      `${walletToIdentity.size} needed sync, ${synced} synced, ${failed} failed`
    );

    return { total: identities.length, toSync: walletToIdentity.size, synced, failed };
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
