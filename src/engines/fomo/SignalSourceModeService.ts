import SignalSourceModeConfig, { SignalSourceMode } from '../../models/SignalSourceModeConfig';
import { logger } from '../../shared/logger';

class SignalSourceModeService {
  private cache: { mode: SignalSourceMode; cachedAt: number } = { mode: 'all_sources', cachedAt: 0 };
  private CACHE_TTL_MS = 5000; // 5 seconds — short to pick up changes quickly

  /** Get the current signal source mode */
  async getMode(): Promise<SignalSourceMode> {
    const now = Date.now();
    if (now - this.cache.cachedAt < this.CACHE_TTL_MS) {
      return this.cache.mode;
    }

    try {
      const doc = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' });
      const mode = doc?.mode || 'all_sources';
      this.cache = { mode, cachedAt: now };
      return mode;
    } catch (err: any) {
      logger.error(`[SIGNAL_SOURCE_MODE] Failed to read: ${err.message}`);
      return this.cache.mode; // Return last known mode on failure
    }
  }

  /** Set the signal source mode */
  async setMode(mode: SignalSourceMode, updatedBy: string): Promise<{ success: boolean; error?: string }> {
    try {
      await SignalSourceModeConfig.findOneAndUpdate(
        { key: 'signal_source_mode' },
        { mode, updatedBy },
        { upsert: true, new: true }
      );

      // Immediately invalidate cache
      this.cache = { mode, cachedAt: Date.now() };
      logger.info(`[SIGNAL_SOURCE_MODE] Changed to ${mode} by ${updatedBy}`);
      return { success: true };
    } catch (err: any) {
      logger.error(`[SIGNAL_SOURCE_MODE] Failed to set: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  /** Convenience: is FOMO ONLY active? */
  async isFomoOnly(): Promise<boolean> {
    return (await this.getMode()) === 'fomo_only';
  }

  /** Convenience: is ALL SOURCES active? */
  async isAllSources(): Promise<boolean> {
    return (await this.getMode()) === 'all_sources';
  }

  /** Convenience: is SINGLE ELITE active? */
  async isSingleElite(): Promise<boolean> {
    return (await this.getMode()) === 'single_elite';
  }

  /** Invalidate cache (called externally if needed) */
  invalidateCache(): void {
    this.cache.cachedAt = 0;
  }
}

export const signalSourceModeService = new SignalSourceModeService();
export default signalSourceModeService;
