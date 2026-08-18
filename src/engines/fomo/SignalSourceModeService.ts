import SignalSourceModeConfig from '../../models/SignalSourceModeConfig';
import { logger } from '../../shared/logger';
import { FomoWalletIndex } from './FomoWalletIndex';

export interface SignalSourceState {
  topTraders: string[];
  blacklist: string[];
}

/** Normalize a handle to the canonical storage form (lowercase, no leading @). */
function normalizeHandle(h: string): string {
  return String(h || '').replace(/^@+/, '').trim().toLowerCase();
}

class SignalSourceModeService {
  private cache: SignalSourceState & { cachedAt: number } = { topTraders: [], blacklist: [], cachedAt: 0 };
  private CACHE_TTL_MS = 5000; // 5 seconds — short to pick up changes quickly

  /** Get the current top traders */
  async getTopTraders(): Promise<string[]> {
    return (await this.getState()).topTraders;
  }

  /** Get the current blacklist */
  async getBlacklist(): Promise<string[]> {
    return (await this.getState()).blacklist;
  }

  /** Get the full signal source state */
  async getState(): Promise<SignalSourceState> {
    const now = Date.now();
    if (now - this.cache.cachedAt < this.CACHE_TTL_MS) {
      return { topTraders: this.cache.topTraders, blacklist: this.cache.blacklist };
    }

    try {
      const doc = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' });
      const topTraders = doc?.topTraders || [];
      const blacklist = doc?.blacklist || [];
      this.cache = { topTraders, blacklist, cachedAt: now };
      return { topTraders, blacklist };
    } catch (err: any) {
      logger.error(`[SIGNAL_SOURCE_MODE] Failed to read: ${err.message}`);
      return { topTraders: this.cache.topTraders, blacklist: this.cache.blacklist }; // Return last known state on failure
    }
  }

  /** Set the top traders list (removes any of them from the blacklist — exclusive). */
  async setTopTraders(topTraders: string[], updatedBy: string): Promise<{ success: boolean; error?: string }> {
    try {
      if (topTraders.length > 20) {
        return { success: false, error: 'Maximum 20 Top Traders allowed.' };
      }

      // Validate all handles against FomoWalletIndex
      for (const handle of topTraders) {
        if (!(await FomoWalletIndex.isFomoHandle(handle))) {
           return { success: false, error: `Handle @${handle} is not a recognized FOMO handle.` };
        }
      }

      const normalizedTraders = topTraders.map(normalizeHandle);

      // Mutually exclusive: a trader can be a Top Trader OR blacklisted, never both.
      const current = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' });
      const blacklist = (current?.blacklist || []).filter(h => !normalizedTraders.includes(h));

      await SignalSourceModeConfig.findOneAndUpdate(
        { key: 'signal_source_mode' },
        { topTraders: normalizedTraders, blacklist, updatedBy },
        { upsert: true, new: true, runValidators: true }
      );

      // Immediately invalidate cache
      this.cache = { topTraders: normalizedTraders, blacklist, cachedAt: Date.now() };
      logger.info(`[SIGNAL_SOURCE_MODE] Top Traders updated to [${normalizedTraders.join(', ')}] by ${updatedBy}`);
      return { success: true };
    } catch (err: any) {
      logger.error(`[SIGNAL_SOURCE_MODE] Failed to set: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  /** Set the blacklist (removes any of them from the Top Traders — exclusive). */
  async setBlacklist(blacklist: string[], updatedBy: string): Promise<{ success: boolean; error?: string }> {
    try {
      const normalizedBlacklist = Array.from(new Set(blacklist.map(normalizeHandle).filter(Boolean)));

      // Mutually exclusive: a trader can be blacklisted OR a Top Trader, never both.
      const current = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' });
      const topTraders = (current?.topTraders || []).filter(h => !normalizedBlacklist.includes(h));

      await SignalSourceModeConfig.findOneAndUpdate(
        { key: 'signal_source_mode' },
        { topTraders, blacklist: normalizedBlacklist, updatedBy },
        { upsert: true, new: true, runValidators: true }
      );

      // Immediately invalidate cache
      this.cache = { topTraders, blacklist: normalizedBlacklist, cachedAt: Date.now() };
      logger.info(`[SIGNAL_SOURCE_MODE] Blacklist updated to [${normalizedBlacklist.join(', ')}] by ${updatedBy}`);
      return { success: true };
    } catch (err: any) {
      logger.error(`[SIGNAL_SOURCE_MODE] Failed to set blacklist: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  /** Invalidate cache (called externally if needed) */
  invalidateCache(): void {
    this.cache.cachedAt = 0;
  }
}

export const signalSourceModeService = new SignalSourceModeService();
export default signalSourceModeService;
