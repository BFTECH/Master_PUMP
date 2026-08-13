import SignalSourceModeConfig from '../../models/SignalSourceModeConfig';
import { logger } from '../../shared/logger';
import { FomoWalletIndex } from './FomoWalletIndex';

export interface SignalSourceState {
  topTraders: string[];
}

class SignalSourceModeService {
  private cache: SignalSourceState & { cachedAt: number } = { topTraders: [], cachedAt: 0 };
  private CACHE_TTL_MS = 5000; // 5 seconds — short to pick up changes quickly

  /** Get the current top traders */
  async getTopTraders(): Promise<string[]> {
    return (await this.getState()).topTraders;
  }

  /** Get the full signal source state */
  async getState(): Promise<SignalSourceState> {
    const now = Date.now();
    if (now - this.cache.cachedAt < this.CACHE_TTL_MS) {
      return { topTraders: this.cache.topTraders };
    }

    try {
      const doc = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' });
      const topTraders = doc?.topTraders || [];
      this.cache = { topTraders, cachedAt: now };
      return { topTraders };
    } catch (err: any) {
      logger.error(`[SIGNAL_SOURCE_MODE] Failed to read: ${err.message}`);
      return { topTraders: this.cache.topTraders }; // Return last known state on failure
    }
  }

  /** Set the top traders list */
  async setTopTraders(topTraders: string[], updatedBy: string): Promise<{ success: boolean; error?: string }> {
    try {
      if (topTraders.length > 15) {
        return { success: false, error: 'Maximum 15 Top Traders allowed.' };
      }

      // Validate all handles against FomoWalletIndex
      for (const handle of topTraders) {
        if (!(await FomoWalletIndex.isFomoHandle(handle))) {
           return { success: false, error: `Handle @${handle} is not a recognized FOMO handle.` };
        }
      }

      const normalizedTraders = topTraders.map(h => h.replace(/^@+/, '').trim().toLowerCase());

      await SignalSourceModeConfig.findOneAndUpdate(
        { key: 'signal_source_mode' },
        { topTraders: normalizedTraders, updatedBy },
        { upsert: true, new: true, runValidators: true }
      );

      // Immediately invalidate cache
      this.cache = { topTraders: normalizedTraders, cachedAt: Date.now() };
      logger.info(`[SIGNAL_SOURCE_MODE] Top Traders updated to [${normalizedTraders.join(', ')}] by ${updatedBy}`);
      return { success: true };
    } catch (err: any) {
      logger.error(`[SIGNAL_SOURCE_MODE] Failed to set: ${err.message}`);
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
