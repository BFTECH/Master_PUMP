import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

export type SignalType = 'high_conviction' | 'early_alpha';

interface ThrottleSlot {
  mint: string;
  finalScore: number;
  symbol: string;
}

/**
 * SignalThrottler — Global daily signal rate controller.
 *
 * HIGH_CONVICTION: max 5/day — top-5 by finalScore, overwrite on superior score.
 * EARLY_ALPHA:     max 15/day — same mechanism, separate counter.
 *
 * Uses Redis for cross-process shared state.
 * Resets automatically at UTC midnight via TTL on the ranking keys.
 *
 * Design rules:
 *  - Overwrite only when new score > minimum in existing ranking.
 *  - Silent elimination of worst candidate — no log spam.
 *  - canEmit() is non-destructive; commit() persists the decision.
 */
export class SignalThrottler {
  private static readonly HC_KEY      = 'pulse:throttle:hc:ranking';
  private static readonly EA_KEY      = 'pulse:throttle:ea:ranking';
  private static readonly HC_LOCK_KEY = 'pulse:throttle:hc:lock';
  private static readonly EA_LOCK_KEY = 'pulse:throttle:ea:lock';

  private static readonly MAX_HC = 5;
  private static readonly MAX_EA = 15;

  // TTL in seconds until midnight UTC
  private static secondsUntilMidnightUTC(): number {
    const now = new Date();
    const midnight = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0, 0, 0, 0
    ));
    return Math.ceil((midnight.getTime() - now.getTime()) / 1000);
  }

  /**
   * Returns true if this signal can be emitted given the daily cap.
   * This is read-only — does NOT persist anything.
   *
   * If the slot is available OR the score beats the current minimum,
   * canEmit returns true. Call commit() after actually sending the alert.
   */
  public static async canEmit(
    mint: string,
    finalScore: number,
    type: SignalType
  ): Promise<boolean> {
    try {
      const redis = QueueManager.getRedisConnection();
      const key = type === 'high_conviction' ? this.HC_KEY : this.EA_KEY;
      const max = type === 'high_conviction' ? this.MAX_HC : this.MAX_EA;

      const raw = await redis.get(key);
      const ranking: ThrottleSlot[] = raw ? JSON.parse(raw) : [];

      // Slot available — no cap reached yet
      if (ranking.length < max) {
        return true;
      }

      // Cap reached — check if new score beats the current worst
      const minScore = Math.min(...ranking.map(s => s.finalScore));
      return finalScore > minScore;
    } catch (err: any) {
      // On Redis failure, allow signal through (fail-open)
      logger.warn(`[SIGNAL_THROTTLER] Redis read failed for canEmit (${type}): ${err.message}. Allowing signal.`);
      return true;
    }
  }

  /**
   * Commits an emitted signal to the daily ranking.
   * If cap is reached and score beats the minimum, silently displaces the worst.
   * If cap is reached and score does NOT beat the minimum, does nothing.
   *
   * Returns true if the signal was committed (i.e., was actually added to ranking).
   */
  public static async commit(
    mint: string,
    finalScore: number,
    symbol: string,
    type: SignalType
  ): Promise<boolean> {
    try {
      const redis = QueueManager.getRedisConnection();
      const key     = type === 'high_conviction' ? this.HC_KEY      : this.EA_KEY;
      const lockKey = type === 'high_conviction' ? this.HC_LOCK_KEY : this.EA_LOCK_KEY;
      const max     = type === 'high_conviction' ? this.MAX_HC       : this.MAX_EA;

      // Lightweight mutex via Redis SET NX PX (non-blocking, 2s TTL)
      const locked = await redis.set(lockKey, '1', 'EX', 2, 'NX');
      if (!locked) {
        // Another process is writing — skip commit this cycle; canEmit already returned true
        logger.debug(`[SIGNAL_THROTTLER] Lock contention for ${type}, commit deferred`);
        return false;
      }

      try {
        const raw = await redis.get(key);
        let ranking: ThrottleSlot[] = raw ? JSON.parse(raw) : [];

        // Already in ranking (dedup by mint)
        const existing = ranking.find(s => s.mint === mint);
        if (existing) {
          if (finalScore > existing.finalScore) {
            existing.finalScore = finalScore;
          }
          // Persist updated ranking
          const ttl = this.secondsUntilMidnightUTC();
          await redis.set(key, JSON.stringify(ranking), 'EX', ttl);
          return true;
        }

        if (ranking.length < max) {
          // Slot available
          ranking.push({ mint, finalScore, symbol });
        } else {
          // Cap reached — displace worst if we beat it (silent)
          const minIdx = ranking.reduce(
            (minI, s, i, arr) => s.finalScore < arr[minI].finalScore ? i : minI,
            0
          );
          if (finalScore > ranking[minIdx].finalScore) {
            ranking[minIdx] = { mint, finalScore, symbol };
          } else {
            // Score didn't beat minimum — do not emit
            return false;
          }
        }

        const ttl = this.secondsUntilMidnightUTC();
        await redis.set(key, JSON.stringify(ranking), 'EX', ttl);
        return true;
      } finally {
        await redis.del(lockKey);
      }
    } catch (err: any) {
      logger.warn(`[SIGNAL_THROTTLER] Redis write failed for commit (${type}): ${err.message}. Signal treated as committed.`);
      return true;
    }
  }

  /**
   * Returns today's current ranking for monitoring/debug purposes.
   */
  public static async getRanking(type: SignalType): Promise<ThrottleSlot[]> {
    try {
      const redis = QueueManager.getRedisConnection();
      const key = type === 'high_conviction' ? this.HC_KEY : this.EA_KEY;
      const raw = await redis.get(key);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }
}
