import { LRUCache } from 'lru-cache';

export class CacheManager {
  // Cache for token metadata (mint -> token info)
  public static tokenCache = new LRUCache<string, any>({
    max: 1000,
    ttl: 1000 * 60 * 15, // 15 minutes TTL
  });

  // Cache for wallet metrics (wallet -> smart wallet profile)
  public static walletCache = new LRUCache<string, any>({
    max: 5000,
    ttl: 1000 * 60 * 60, // 1 hour TTL
  });

  // Cache for wallet age in days (wallet -> age in days)
  public static walletAgeCache = new LRUCache<string, number>({
    max: 5000,
    ttl: 1000 * 60 * 60 * 24, // 24 hours TTL
  });

  // Cache for fomo identity (wallet -> IFomoIdentity or 'NOT_FOUND')
  public static fomoIdentityCache = new LRUCache<string, any>({
    max: 2000,
    ttl: 1000 * 60 * 60, // 1 hour TTL
  });

  /**
   * In-memory analysis lock cache — prevents duplicate heavy-analysis for the
   * same token within a 60-second window (backed by Redis at ingestion layer,
   * this is the fast in-process guard for worker processes).
   * TTL mirrors TOKEN_ANALYSIS_COOLDOWN_MS from config.ts.
   */
  public static analysisLockCache = new LRUCache<string, true>({
    max: 2000,
    ttl: 1000 * 60, // 60 seconds TTL
  });

  /**
   * Short-lived dedup cache for candidate tokens seen recently.
   * Prevents the same newly-detected mint from being enqueued multiple times
   * when both PumpPortal and PumpDev fire events for the same token within
   * a short window. TTL kept short (30s) — Redis is the authoritative dedup.
   */
  public static tokenCandidateCache = new LRUCache<string, true>({
    max: 5000,
    ttl: 1000 * 30, // 30 seconds TTL
  });

  /**
   * Trade reconstruction result cache (mint -> partial trade summary).
   * Caches the result of expensive Helius/Alchemy calls so the same mint
   * is not re-fetched within its 60s cooldown window.
   */
  public static tradeReconstructionCache = new LRUCache<string, any>({
    max: 500,
    ttl: 1000 * 120, // 120 seconds TTL — mirrors analysis cooldown
  });

  /**
   * Short-lived cache for Full Risk results to prevent redundant heavy computations.
   * TTL is set to 10 seconds.
   */
  public static fullRiskCache = new LRUCache<string, any>({
    max: 500,
    ttl: 1000 * 10,
  });

  /**
   * On-chain holder count per mint (mint -> count). Only the on-demand scan in
   * HeliusProvider.getHolderCount fills it. TTL is short on purpose: a mint we
   * alert on is minutes old and gains holders by the minute, so a longer TTL
   * would show a stale count. `undefined` results are never cached (a failure
   * must be retryable), which is why the cache is typed to `number`.
   */
  public static holderCountCache = new LRUCache<string, number>({
    max: 2000,
    ttl: 1000 * 300, // 5 minutes TTL
  });
}
