import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

export type SignalType = 'high_conviction' | 'early_alpha' | 'safe_early' | 'organic_momentum';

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
 * SAFE_EARLY:      max 20/day — stable survivor tokens.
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
  private static readonly SE_KEY      = 'pulse:throttle:se:ranking';
  private static readonly OM_KEY      = 'pulse:throttle:om:ranking';
  private static readonly HC_LOCK_KEY = 'pulse:throttle:hc:lock';
  private static readonly EA_LOCK_KEY = 'pulse:throttle:ea:lock';
  private static readonly SE_LOCK_KEY = 'pulse:throttle:se:lock';
  private static readonly OM_LOCK_KEY = 'pulse:throttle:om:lock';

  private static readonly MAX_HC = 9999; // Límite removido a petición del usuario
  private static readonly MAX_EA = 9999;
  private static readonly MAX_SE = 20; // 20 safe early signals per day
  private static readonly MAX_OM = 9999; // Organic Momentum, unlimited since it's hard to hit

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
   * Atomically checks if the signal can be emitted and, if so, commits it to the daily ranking.
   * This uses a spinlock to handle high concurrency.
   *
   * Returns true if the signal was successfully committed (i.e., slot acquired).
   */
  public static async attemptCommit(
    mint: string,
    finalScore: number,
    symbol: string,
    type: SignalType
  ): Promise<boolean> {
    const redis = QueueManager.getRedisConnection();
    const key     = type === 'high_conviction' ? this.HC_KEY      : (type === 'safe_early' ? this.SE_KEY : (type === 'organic_momentum' ? this.OM_KEY : this.EA_KEY));
    const lockKey = type === 'high_conviction' ? this.HC_LOCK_KEY : (type === 'safe_early' ? this.SE_LOCK_KEY : (type === 'organic_momentum' ? this.OM_LOCK_KEY : this.EA_LOCK_KEY));
    const max     = type === 'high_conviction' ? this.MAX_HC       : (type === 'safe_early' ? this.MAX_SE : (type === 'organic_momentum' ? this.MAX_OM : this.MAX_EA));

    const maxRetries = 10;
    const retryDelayMs = 50;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const locked = await redis.set(lockKey, '1', 'EX', 2, 'NX');
        if (!locked) {
          await new Promise(resolve => setTimeout(resolve, retryDelayMs));
          continue; // Spinlock retry
        }

        try {
          const raw = await redis.get(key);
          let ranking: ThrottleSlot[] = raw ? JSON.parse(raw) : [];

          // Already in ranking (dedup by mint)
          const existing = ranking.find(s => s.mint === mint);
          if (existing) {
            if (finalScore > existing.finalScore) {
              existing.finalScore = finalScore;
              const ttl = this.secondsUntilMidnightUTC();
              await redis.set(key, JSON.stringify(ranking), 'EX', ttl);
            }
            return true;
          }

          if (ranking.length < max) {
            ranking.push({ mint, finalScore, symbol });
          } else {
            const minIdx = ranking.reduce(
              (minI, s, i, arr) => s.finalScore < arr[minI].finalScore ? i : minI,
              0
            );
            if (finalScore > ranking[minIdx].finalScore) {
              ranking[minIdx] = { mint, finalScore, symbol };
            } else {
              // Cap reached and score didn't beat minimum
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
        logger.warn(`[SIGNAL_THROTTLER] Redis write failed for attemptCommit (${type}): ${err.message}. Fail-open.`);
        return true;
      }
    }

    logger.warn(`[SIGNAL_THROTTLER] Max retries reached acquiring lock for ${type}. Fail-open.`);
    return true; // Fail open if Redis is extremely congested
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
