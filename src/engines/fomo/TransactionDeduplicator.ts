/**
 * TransactionDeduplicator — Persistent signature deduplication
 * =============================================================
 * - In-memory Set for fast lookups (< 1ms)
 * - Redis TTL-backed for survival across PM2 restarts
 * - Watermark/cursor per wallet to skip historical transactions on bootstrap
 */

import { QueueManager } from '../../queue/QueueManager';
import { logger } from '../../shared/logger';

const REDIS_PREFIX = 'pulse:fomo:dedup:';
const REDIS_TTL = 1800; // 30 minutes

class TransactionDeduplicatorService {
  private memorySet = new Set<string>();
  private walletWatermarks = new Map<string, string>(); // wallet → latest signature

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
      this.walletWatermarks.set(wallet, signature);
      logger.info(`[FOMO_DEDUP] Wallet ${wallet.substring(0, 8)} bootstrapped. Watermark set, skipping historical.`);
      return false;
    }

    // Already past watermark — process normally
    if (signature === watermark) return false; // Exact match = already seen
    return true;
  }

  /**
   * Update the watermark for a wallet after processing a signature.
   */
  public advanceWatermark(wallet: string, signature: string): void {
    this.walletWatermarks.set(wallet, signature);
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
