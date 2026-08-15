import FomoSignalControl from '../../models/FomoSignalControl';
import { logger } from '../../shared/logger';

/**
 * FomoSignalControlService — read/write the global pause switch.
 * =============================================================================
 * Written by the Telegram bot (button) and read by the alert service in the
 * `pulse-fomo` process on every send. The short cache (2s) keeps reads cheap
 * under alert bursts while still picking up bot toggles almost immediately.
 */
class FomoSignalControlService {
  private cache = { paused: false, cachedAt: 0 };
  private CACHE_TTL_MS = 2000;

  async isPaused(): Promise<boolean> {
    const now = Date.now();
    if (now - this.cache.cachedAt < this.CACHE_TTL_MS) return this.cache.paused;
    try {
      const doc = await FomoSignalControl.findOne({ key: 'fomo_signal_control' }).lean();
      const paused = !!doc?.signalsPaused;
      this.cache = { paused, cachedAt: now };
      return paused;
    } catch (err: any) {
      logger.error(`[SIGNAL_CONTROL] read error: ${err.message}`);
      return this.cache.paused; // fail-safe: last known state
    }
  }

  async setPaused(paused: boolean, by: string): Promise<void> {
    const now = new Date();
    await FomoSignalControl.findOneAndUpdate(
      { key: 'fomo_signal_control' },
      {
        $set: paused
          ? { signalsPaused: true, pausedBy: by, pausedAt: now }
          : { signalsPaused: false, resumedBy: by, resumedAt: now },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    this.cache = { paused, cachedAt: Date.now() };
    logger.info(`[SIGNAL_CONTROL] Signal sending ${paused ? 'PAUSED' : 'RESUMED'} by ${by}`);
  }
}

export const fomoSignalControlService = new FomoSignalControlService();
export default fomoSignalControlService;
