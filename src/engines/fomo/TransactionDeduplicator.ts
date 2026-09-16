/**
 * TransactionDeduplicator — Persistent signature deduplication
 * =============================================================
 * - In-memory Set for fast lookups (<1ms)
 * - Redis TTL-backed for survival across PM2 restarts
 * - Watermark/cursor per wallet to skip historical transactions on bootstrap
 * - Watermark/cursor ALSO persisted in Redis: without it a restart re-bootstrapped
 *   every wallet (adopting the newest signature and processing NOTHING), so every
 *   trade that landed during the restart window was silently skipped.
 */

import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

const REDIS_PREFIX = 'pulse:fomo:dedup:';
const REDIS_TTL = 1800; // 30 minutes

// Per-wallet cursors, stored as a Redis hash (wallet → latest processed
// signature). A hash instead of a JSON blob because the cursor advances once per
// processed signature — often dozens of times per poll — so rewriting the whole
// map each time would be wasteful.
const WATERMARK_KEY = 'pulse:fomo:watermarks';
// Refreshed on every write. Long enough that a wallet which stays in the
// observation scope never loses its cursor across a restart, short enough that
// wallets which left the scope are eventually reclaimed.
const WATERMARK_TTL = 7 * 24 * 60 * 60; // 7 days
const WATERMARK_PERSIST_DEBOUNCE_MS = 3_000;

class TransactionDeduplicatorService {
  private memorySet = new Set<string>();
  private walletWatermarks = new Map<string, string>(); // wallet → latest signature

  // Watermark persistence (see WATERMARK_KEY above).
  private dirtyWatermarks = new Set<string>();
  private watermarkPersistTimer: NodeJS.Timeout | null = null;

  /**
   * Check if a signature has already been processed (memory + Redis).
   */
  public async isDuplicate(signature: string): Promise<boolean> {
    // Fast path: in-memory
    if (this.memorySet.has(signature)) return true;

    // Redis fallback (survives restarts)
    try {
      const redis = QueueManager.getRedisConnection();
      if (redis) {
        const exists = await redis.exists(`${REDIS_PREFIX}${signature}`);
        if (exists) {
          this.memorySet.add(signature); // Populate memory cache
          return true;
        }
      }
    } catch {}

    return false;
  }

  /**
   * Mark a signature as processed (memory + Redis).
   */
  public async markProcessed(signature: string): Promise<void> {
    this.memorySet.add(signature);

    try {
      const redis = QueueManager.getRedisConnection();
      if (redis) {
        await redis.set(`${REDIS_PREFIX}${signature}`, '1', 'EX', REDIS_TTL);
      }
    } catch (err: any) {
      logger.debug(`[FOMO_DEDUP] Redis mark error: ${err.message}`);
    }
  }

  /**
   * Get the watermark (last processed signature) for a wallet.
   */
  public getWatermark(wallet: string): string | null {
    return this.walletWatermarks.get(wallet) || null;
  }

  /**
   * Check if a signature is NEWER than the wallet's watermark.
   * On first call (no watermark), records the signature as watermark WITHOUT emitting.
   * Returns true only for signatures AFTER the watermark was established.
   */
  public isAfterWatermark(wallet: string, signature: string): boolean {
    const watermark = this.walletWatermarks.get(wallet);

    if (!watermark) {
      // First time seeing this wallet — set watermark, skip this signature
      this.advanceWatermark(wallet, signature);
      logger.info(`[FOMO_DEDUP] Wallet ${wallet.substring(0, 8)} bootstrapped. Watermark set, skipping historical.`);
      return false;
    }

    // Already past watermark — process normally
    if (signature === watermark) return false; // Exact match = already seen
    return true;
  }

  /**
   * Update the watermark for a wallet after processing a signature.
   *
   * Marks the wallet dirty and schedules a debounced Redis write. The debounce is
   * safe because `markProcessed` writes the per-signature dedup key to Redis
   * IMMEDIATELY (not debounced), so if the process dies inside the window the
   * re-fetched signatures are recognised as duplicates and skipped.
   */
  public advanceWatermark(wallet: string, signature: string): void {
    this.walletWatermarks.set(wallet, signature);
    this.dirtyWatermarks.add(wallet);
    this.scheduleWatermarkPersist();
  }

  /**
   * Restores the per-wallet cursors persisted by a previous run.
   * Returns the number of wallets restored (for the startup log).
   *
   * A missing or unreadable snapshot is NOT fatal: those wallets simply
   * bootstrap (adopt the newest signature and skip history) as before.
   */
  public async loadWatermarks(): Promise<number> {
    try {
      const redis = QueueManager.getRedisConnection();
      const stored = await redis.hgetall(WATERMARK_KEY);
      let restored = 0;
      for (const [wallet, signature] of Object.entries(stored || {})) {
        if (typeof signature !== 'string' || signature.length === 0) continue;
        this.walletWatermarks.set(wallet, signature);
        restored++;
      }
      return restored;
    } catch (err: any) {
      logger.warn(`[FOMO_DEDUP] Could not restore watermarks: ${err.message}`);
      return 0;
    }
  }

  /**
   * Coalesces bursts of cursor advances into one Redis pipeline every few
   * seconds, so a backlog of 100 signatures does not mean 100 round-trips.
   */
  private scheduleWatermarkPersist(): void {
    if (this.watermarkPersistTimer) return;
    this.watermarkPersistTimer = setTimeout(() => {
      this.watermarkPersistTimer = null;
      this.persistWatermarks().catch((err) =>
        logger.debug(`[FOMO_DEDUP] Watermark persist error: ${err.message}`)
      );
    }, WATERMARK_PERSIST_DEBOUNCE_MS);
  }

  private async persistWatermarks(): Promise<void> {
    if (this.dirtyWatermarks.size === 0) return;

    const wallets = Array.from(this.dirtyWatermarks);
    this.dirtyWatermarks.clear();

    try {
      const redis = QueueManager.getRedisConnection();
      const pipeline = redis.pipeline();
      for (const wallet of wallets) {
        const signature = this.walletWatermarks.get(wallet);
        if (signature) pipeline.hset(WATERMARK_KEY, wallet, signature);
      }
      pipeline.expire(WATERMARK_KEY, WATERMARK_TTL);
      await pipeline.exec();
    } catch (err: any) {
      // Put them back so the next schedule retries instead of dropping a cursor
      // (a lost cursor means a blind restart, not a crash).
      for (const wallet of wallets) this.dirtyWatermarks.add(wallet);
      throw err;
    }
  }

  /**
   * Clean up in-memory caches periodically.
   */
  public cleanMemory(): void {
    if (this.memorySet.size > 50000) {
      const arr = Array.from(this.memorySet);
      this.memorySet = new Set(arr.slice(-25000));
    }
  }
}

export const txDeduplicator = new TransactionDeduplicatorService();
