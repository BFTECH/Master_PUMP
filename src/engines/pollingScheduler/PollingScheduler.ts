import { logger } from '../../shared/logger';
import { 
  POLLING_INTERVAL_HIGH, 
  POLLING_INTERVAL_MEDIUM, 
  POLLING_INTERVAL_LOW 
} from '../../shared/config';
import { riskAnalysisQueue } from '../../queue/queues';
import Token from '../../models/Token';

class PollingSchedulerService {
  private activeTimers = new Map<string, NodeJS.Timeout>();
  private activeIntervals = new Map<string, number>(); // track active interval per token

  /**
   * Schedules or updates reanalysis interval for a token based on its alpha score.
   */
  public scheduleReanalysis(mint: string, alphaScore: number) {
    // 1. Calculate interval based on alpha score
    let intervalMs = POLLING_INTERVAL_LOW;
    if (alphaScore > 85) {
      intervalMs = POLLING_INTERVAL_HIGH;
    } else if (alphaScore >= 60) {
      intervalMs = POLLING_INTERVAL_MEDIUM;
    }

    // 2. Check if there's already a timer with the exact same interval
    const existingInterval = this.activeIntervals.get(mint);
    if (existingInterval === intervalMs) {
      // Already scheduled with the correct frequency, do nothing
      return;
    }

    // 3. Cancel existing timer if it exists
    this.cancelReanalysis(mint);

    logger.info(`[POLLING_SCHEDULER] Scheduling reanalysis for token ${mint} every ${intervalMs / 1000}s (Alpha: ${alphaScore})`);
    
    // 4. Create recurring timer
    const timer = setInterval(async () => {
      try {
        // Double-check if token is still active (not graduated/rugged/dead)
        const token = await Token.findOne({ mint }).lean();
        if (!token || token.status === 'graduated' || token.status === 'dead' || token.status === 'rugged') {
          logger.info(`[POLLING_SCHEDULER] Token ${mint} is no longer active (status: ${token?.status || 'deleted'}). Cancelling polling.`);
          this.cancelReanalysis(mint);
          return;
        }

        // Auto-kill polling for tokens older than 2 hours to prevent memory leaks and RPC credit waste
        const twoHoursMs = 2 * 60 * 60 * 1000;
        if (token.firstSeenAt && (Date.now() - new Date(token.firstSeenAt).getTime() > twoHoursMs)) {
          logger.info(`[POLLING_SCHEDULER] Token ${mint} reached max polling age (2 hours). Marking as dead and cancelling polling.`);
          await Token.updateOne({ mint }, { status: 'dead' });
          this.cancelReanalysis(mint);
          return;
        }

        logger.debug(`[POLLING_SCHEDULER] Triggering scheduled reanalysis for token: ${mint}`);
        await riskAnalysisQueue.add('risk-analysis', { mint });
      } catch (err: any) {
        logger.error(`[POLLING_SCHEDULER] Error during scheduled reanalysis for ${mint}:`, err.message);
      }
    }, intervalMs);

    this.activeTimers.set(mint, timer);
    this.activeIntervals.set(mint, intervalMs);
  }

  /**
   * Cancels any scheduled reanalysis for a token.
   */
  public cancelReanalysis(mint: string) {
    const timer = this.activeTimers.get(mint);
    if (timer) {
      clearInterval(timer);
      this.activeTimers.delete(mint);
      this.activeIntervals.delete(mint);
      logger.debug(`[POLLING_SCHEDULER] Cancelled polling scheduler for token: ${mint}`);
    }
  }

  /**
   * Reschedules a token if the score changed enough to warrant a different polling interval.
   */
  public reschedule(mint: string, newScore: number) {
    this.scheduleReanalysis(mint, newScore);
  }

  /**
   * Cancels all timers. Call this on graceful shutdown.
   */
  public cancelAll() {
    logger.info(`[POLLING_SCHEDULER] Stopping all ${this.activeTimers.size} active polling timers...`);
    for (const [mint, timer] of this.activeTimers.entries()) {
      clearInterval(timer);
    }
    this.activeTimers.clear();
    this.activeIntervals.clear();
    logger.info('[POLLING_SCHEDULER] All polling timers stopped.');
  }
}

export const PollingScheduler = new PollingSchedulerService();
