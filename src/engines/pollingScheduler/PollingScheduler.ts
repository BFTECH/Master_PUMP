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
  public scheduleReanalysis(mint: string, alphaScore: number, status?: string) {
    // 0. Check eligibility:
    // If status is provided and is not eligible, cancel reanalysis.
    if (status && !['candidate', 'promising', 'high_conviction_candidate'].includes(status)) {
      this.cancelReanalysis(mint);
      return;
    }

    // 1. Calculate adaptive interval based on status and alpha score
    let intervalMs = 15 * 60 * 1000; // Default: 15 min (Alpha = 0)
    if (status === 'high_conviction_candidate') {
      intervalMs = 60 * 1000; // 1 min
    } else if (status === 'promising') {
      intervalMs = 5 * 60 * 1000; // 5 min
    } else {
      // candidate status or unknown status (first run/bootstrap)
      if (alphaScore > 40) {
        intervalMs = 60 * 1000; // 1 min
      } else if (alphaScore >= 20) {
        intervalMs = 5 * 60 * 1000; // 5 min
      } else if (alphaScore > 0) {
        intervalMs = 10 * 60 * 1000; // 10 min
      }
    }

    // 2. Check if there's already a timer with the exact same interval
    const existingInterval = this.activeIntervals.get(mint);
    if (existingInterval === intervalMs) {
      // Already scheduled with the correct frequency, do nothing
      return;
    }

    // 3. Cancel existing timer if it exists
    this.cancelReanalysis(mint);

    logger.info(`[POLLING_SCHEDULER] Scheduling reanalysis for token ${mint} every ${intervalMs / 1000}s (Alpha: ${alphaScore}, Status: ${status || 'unknown'})`);
    
    // 4. Create recurring timer
    const timer = setInterval(async () => {
      try {
        // Double-check if token is still active (only candidate, promising, high_conviction_candidate)
        const token = await Token.findOne({ mint }).lean();
        if (!token || !['candidate', 'promising', 'high_conviction_candidate'].includes(token.status)) {
          logger.info(`[POLLING_SCHEDULER] Token ${mint} is no longer active (status: ${token?.status || 'deleted'}). Cancelling polling.`);
          this.cancelReanalysis(mint);
          return;
        }

        // Adaptive Max Polling Age based on Status
        let maxAgeMs = 120 * 60 * 1000; // default 120 min
        if (token.status === 'candidate') {
          maxAgeMs = 15 * 60 * 1000; // Phase 1 limit: 15 min
        } else if (token.status === 'promising') {
          maxAgeMs = 30 * 60 * 1000; // Phase 2 limit: 30 min
        } else if (token.status === 'high_conviction_candidate') {
          maxAgeMs = 120 * 60 * 1000; // Phase 3 limit: 120 min
        }

        if (token.firstSeenAt && (Date.now() - new Date(token.firstSeenAt).getTime() > maxAgeMs)) {
          logger.info(`[POLLING_SCHEDULER] Token ${mint} reached max polling age (${maxAgeMs / 1000 / 60} mins) for status ${token.status}. Marking as dead and cancelling polling.`);
          
          const { MetricsCollector } = await import('../../shared/metrics');
          if (token.status === 'promising') {
            await MetricsCollector.incrementFalseProgressionsEarly();
          } else if (token.status === 'high_conviction_candidate') {
            await MetricsCollector.incrementFalseProgressionsLate();
          }

          await Token.updateOne({ mint }, { status: 'dead' });
          this.cancelReanalysis(mint);
          return;
        }

        // Deduplication: check if active or waiting job already exists in BullMQ
        const existingJob = await riskAnalysisQueue.getJob(`risk-analysis__${mint}`);
        if (existingJob) {
          const { MetricsCollector } = await import('../../shared/metrics');
          await MetricsCollector.incrementRpcAvoidedDedup();
          logger.debug(`[POLLING_SCHEDULER] Job risk-analysis:${mint} already exists in queue. Skipping duplicate enqueue.`);
          return;
        }

        logger.debug(`[POLLING_SCHEDULER] Triggering scheduled reanalysis for token: ${mint}`);
        await riskAnalysisQueue.add('risk-analysis', { mint }, { jobId: `risk-analysis__${mint}`, removeOnComplete: true, removeOnFail: true });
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
      logger.debug(`[POLLING_SCHEDULER] Cancelled polling scheduler for token: ${mint}`);
    }
    this.activeIntervals.delete(mint);
  }

  public getActiveCount(): number {
    return this.activeTimers.size;
  }

  /**
   * Reschedules a token if the score changed enough to warrant a different polling interval.
   */
  public reschedule(mint: string, newScore: number, status?: string) {
    this.scheduleReanalysis(mint, newScore, status);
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
