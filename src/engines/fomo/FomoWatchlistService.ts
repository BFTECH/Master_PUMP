import FomoWatchlist, { IFomoWatchlist, IdentityStatus } from '../../models/FomoWatchlist';
import { logger } from '../../shared/logger';

export interface WatchlistAddResult {
  success: boolean;
  entry?: IFomoWatchlist;
  error?: string;
  alreadyExists?: boolean;
}

export interface WatchlistStats {
  total: number;
  active: number;
  unresolved: number;
  disabled: number;
  wallets: number;
  handles: number;
}

export interface WatchedInfo {
  watched: boolean;
  source: 'fomo';
  handle?: string;
  wallet?: string;
  enabled: boolean;
}

class FomoWatchlistService {

  // ─── ADD ──────────────────────────────────────────────────────────────────

  /**
   * Add a FOMO handle to the watchlist. Handles are normalized (lowercase, @ stripped).
   * If the handle already exists, returns the existing entry.
   */
  async addHandle(rawHandle: string, addedBy: string): Promise<WatchlistAddResult> {
    const handle = FomoWatchlist.normalizeHandle(rawHandle);

    if (!handle || handle.length < 2) {
      return { success: false, error: 'Handle demasiado corto o inválido.' };
    }

    const existing = await FomoWatchlist.findOne({ handle });
    if (existing) {
      return { success: false, alreadyExists: true, entry: existing, error: 'Este handle ya está registrado.' };
    }

    try {
      const entry = await FomoWatchlist.create({
        source: 'fomo',
        type: 'handle',
        handle,
        identityStatus: 'unresolved',
        enabled: true,
        addedBy,
      });
      logger.info(`[FOMO_WATCHLIST] Handle added: @${handle} by ${addedBy}`);
      return { success: true, entry };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Add a FOMO wallet to the watchlist. Validates Solana address format.
   */
  async addWallet(rawWallet: string, addedBy: string): Promise<WatchlistAddResult> {
    const wallet = rawWallet.trim();

    if (!FomoWatchlist.isValidWallet(wallet)) {
      return { success: false, error: 'Dirección Solana inválida.' };
    }

    const existing = await FomoWatchlist.findOne({ wallet });
    if (existing) {
      return { success: false, alreadyExists: true, entry: existing, error: 'Esta wallet ya está registrada.' };
    }

    try {
      const entry = await FomoWatchlist.create({
        source: 'fomo',
        type: 'wallet',
        wallet,
        identityStatus: 'resolved',
        enabled: true,
        addedBy,
        lastVerifiedAt: new Date(),
      });
      logger.info(`[FOMO_WATCHLIST] Wallet added: ${wallet.substring(0, 12)}... by ${addedBy}`);
      return { success: true, entry };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Smart add: detect if input is a handle or wallet and add accordingly.
   */
  async smartAdd(input: string, addedBy: string): Promise<WatchlistAddResult> {
    const clean = input.trim();

    // If it starts with @ or looks like a handle (no base58 chars)
    if (clean.startsWith('@') || (!FomoWatchlist.isValidWallet(clean) && /^[a-zA-Z0-9_]+$/.test(clean))) {
      return this.addHandle(clean, addedBy);
    }

    // If it looks like a Solana wallet
    if (FomoWatchlist.isValidWallet(clean)) {
      return this.addWallet(clean, addedBy);
    }

    return { success: false, error: 'No se pudo detectar si es un handle o una wallet. Usa @handle o pega la dirección completa.' };
  }

  // ─── QUERY ────────────────────────────────────────────────────────────────

  /** Find by normalized handle */
  async findByHandle(handle: string): Promise<IFomoWatchlist | null> {
    return FomoWatchlist.findOne({ handle: FomoWatchlist.normalizeHandle(handle) });
  }

  /** Find by wallet address */
  async findByWallet(wallet: string): Promise<IFomoWatchlist | null> {
    return FomoWatchlist.findOne({ wallet: wallet.trim() });
  }

  /** Search by handle or wallet (partial match) */
  async search(query: string): Promise<IFomoWatchlist[]> {
    const q = query.trim().toLowerCase();

    // Exact handle match
    const byHandle = await FomoWatchlist.find({ handle: q }).lean();

    // Exact wallet match
    const byWallet = await FomoWatchlist.find({ wallet: q }).lean();

    // Partial handle match
    const byPartialHandle = await FomoWatchlist.find({
      handle: { $regex: q, $options: 'i' }
    }).limit(10).lean();

    // Partial wallet match
    const byPartialWallet = await FomoWatchlist.find({
      wallet: { $regex: q, $options: 'i' }
    }).limit(10).lean();

    // Merge and deduplicate by _id
    const seen = new Set<string>();
    const results: IFomoWatchlist[] = [];
    for (const r of [...byHandle, ...byWallet, ...byPartialHandle, ...byPartialWallet]) {
      const id = r._id.toString();
      if (!seen.has(id)) {
        seen.add(id);
        results.push(r as any as IFomoWatchlist);
      }
    }
    return results.slice(0, 10);
  }

  /** Get all enabled watchlist entries */
  async getEnabled(): Promise<IFomoWatchlist[]> {
    return FomoWatchlist.find({ enabled: true }).sort({ createdAt: -1 }).lean() as any as IFomoWatchlist[];
  }

  /** Get paginated list */
  async list(page: number = 1, perPage: number = 5): Promise<{ entries: IFomoWatchlist[]; total: number }> {
    const total = await FomoWatchlist.countDocuments({});
    const entries = await FomoWatchlist.find({})
      .sort({ createdAt: -1 })
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean();
    return { entries: entries as any as IFomoWatchlist[], total };
  }

  /** Get paginated list of handle entries (type=handle or with a handle) */
  async listHandles(page: number = 1, perPage: number = 10): Promise<{ entries: IFomoWatchlist[]; total: number }> {
    const filter = { handle: { $exists: true, $ne: null }, enabled: true };
    const total = await FomoWatchlist.countDocuments(filter);
    const entries = await FomoWatchlist.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean();
    return { entries: entries as any as IFomoWatchlist[], total };
  }

  /**
   * Check if a wallet is in the FOMO watchlist (enabled OR disabled).
   * Returns the entry with its `enabled` flag so callers can distinguish
   * disabled entries (FOMO_DISABLED) from wallets not in the watchlist.
   */
  async isWatched(wallet: string): Promise<WatchedInfo | null> {
    const entry = await FomoWatchlist.findOne({
      wallet: wallet.trim(),
    }).lean();

    if (!entry) return null;

    return {
      watched: true,
      source: 'fomo',
      handle: entry.handle,
      wallet: entry.wallet,
      enabled: entry.enabled,
    };
  }

  // ─── MUTATION ─────────────────────────────────────────────────────────────

  /** Disable (soft delete) an entry */
  async disable(id: string, updatedBy: string): Promise<boolean> {
    const result = await FomoWatchlist.findByIdAndUpdate(id, {
      enabled: false,
      identityStatus: 'disabled' as IdentityStatus,
      updatedBy,
    });
    if (result) {
      logger.info(`[FOMO_WATCHLIST] Disabled: ${result.handle || result.wallet} by ${updatedBy}`);
    }
    return !!result;
  }

  /** Re-enable an entry */
  async enable(id: string, updatedBy: string): Promise<boolean> {
    const entry = await FomoWatchlist.findById(id);
    if (!entry) return false;

    const newStatus: IdentityStatus = entry.wallet ? 'resolved' : 'unresolved';
    await FomoWatchlist.findByIdAndUpdate(id, {
      enabled: true,
      identityStatus: newStatus,
      updatedBy,
    });
    logger.info(`[FOMO_WATCHLIST] Enabled: ${entry.handle || entry.wallet} by ${updatedBy}`);
    return true;
  }

  /** Resolve a handle by linking it to a wallet */
  async resolveHandle(handle: string, wallet: string, updatedBy: string): Promise<boolean> {
    const normalized = FomoWatchlist.normalizeHandle(handle);
    if (!FomoWatchlist.isValidWallet(wallet)) return false;

    const result = await FomoWatchlist.findOneAndUpdate(
      { handle: normalized },
      {
        wallet,
        identityStatus: 'resolved',
        enabled: true,
        updatedBy,
        lastVerifiedAt: new Date(),
      }
    );
    if (result) {
      logger.info(`[FOMO_WATCHLIST] Resolved: @${normalized} → ${wallet.substring(0, 12)}... by ${updatedBy}`);
    }
    return !!result;
  }

  // ─── STATS ────────────────────────────────────────────────────────────────

  async getStats(): Promise<WatchlistStats> {
    const FomoTradeEvent = require('../../models/FomoTradeEvent').default;

    const total = await FomoTradeEvent.countDocuments();
    const active = await FomoTradeEvent.countDocuments({ correlationStatus: 'PENDING' });
    const disabled = await FomoTradeEvent.countDocuments({ correlationStatus: 'IGNORED' });
    const unresolved = await FomoTradeEvent.countDocuments({ correlationStatus: 'UNMATCHED' });

    // Authority-verified identities (FomoIdentity = AUTHORITY). The on-chain
    // IdentityCorrelation collection is EVIDENCE and must not drive these stats.
    const FomoIdentity = require('../../models/FomoIdentity').default;
    const authorityQuery = {
      verified: true,
      isActive: true,
      verificationSource: { $in: ['fomoscan_extension', 'fomoscan_api'] },
    };
    const handles = await FomoIdentity.countDocuments(authorityQuery);
    const wallets = (await FomoIdentity.distinct('wallet', authorityQuery)).length;

    return { total, active, unresolved, disabled, wallets, handles };
  }
}

export const fomoWatchlistService = new FomoWatchlistService();
export default fomoWatchlistService;
