import SignalSourceModeConfig, { SignalSourceMode } from '../../models/SignalSourceModeConfig';
import { logger } from '../../shared/logger';

export interface SignalSourceState {
  mode: SignalSourceMode;
  handle: string | null;
}

class SignalSourceModeService {
  private cache: SignalSourceState & { cachedAt: number } = { mode: 'all_sources', handle: null, cachedAt: 0 };
  private CACHE_TTL_MS = 5000; // 5 seconds — short to pick up changes quickly

  /** Get the current signal source mode */
  async getMode(): Promise<SignalSourceMode> {
    return (await this.getState()).mode;
  }

  /** Get the currently selected handle (only meaningful in single_handle mode) */
  async getHandle(): Promise<string | null> {
    return (await this.getState()).handle;
  }

  /** Get the full signal source state (mode + selected handle) */
  async getState(): Promise<SignalSourceState> {
    const now = Date.now();
    if (now - this.cache.cachedAt < this.CACHE_TTL_MS) {
      return { mode: this.cache.mode, handle: this.cache.handle };
    }

    try {
      const doc = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' });
      const mode = doc?.mode || 'all_sources';
      const handle = doc?.handle || null;
      this.cache = { mode, handle, cachedAt: now };
      return { mode, handle };
    } catch (err: any) {
      logger.error(`[SIGNAL_SOURCE_MODE] Failed to read: ${err.message}`);
      return { mode: this.cache.mode, handle: this.cache.handle }; // Return last known state on failure
    }
  }

  /** Set the signal source mode. `handle` is required when mode === 'single_handle'. */
  async setMode(mode: SignalSourceMode, updatedBy: string, handle?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const normalizedHandle = handle ? handle.replace(/^@+/, '').trim().toLowerCase() : null;
      const storedHandle = mode === 'single_handle' ? normalizedHandle : null;

      await SignalSourceModeConfig.findOneAndUpdate(
        { key: 'signal_source_mode' },
        { mode, handle: storedHandle, updatedBy },
        { upsert: true, new: true }
      );

      // Immediately invalidate cache
      this.cache = { mode, handle: storedHandle, cachedAt: Date.now() };
      logger.info(
        `[SIGNAL_SOURCE_MODE] Changed to ${mode} by ${updatedBy}` +
        (storedHandle ? ` (handle: @${storedHandle})` : '')
      );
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

  /** Convenience: is SINGLE HANDLE active? */
  async isSingleHandle(): Promise<boolean> {
    return (await this.getMode()) === 'single_handle';
  }

  /** Invalidate cache (called externally if needed) */
  invalidateCache(): void {
    this.cache.cachedAt = 0;
  }
}

export const signalSourceModeService = new SignalSourceModeService();
export default signalSourceModeService;
