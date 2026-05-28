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

  // Cache for token scores (mint -> alpha score & risk score snapshot)
  public static scoreCache = new LRUCache<string, any>({
    max: 1000,
    ttl: 1000 * 60 * 2, // 2 minutes TTL
  });
}
