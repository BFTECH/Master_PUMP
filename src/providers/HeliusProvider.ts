import { config } from '../shared/config';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { HealthMonitor } from '../shared/HealthMonitor';
import { RpcPoolManager } from './RpcPoolManager';
import { CacheManager } from '../shared/cache';

export class HeliusProvider {
  // ── Holder count (on demand) ────────────────────────────────────────────
  // Token programs a mint can be owned by: SPL Token and Token-2022. Both put
  // the mint at offset 0 of the account, so the hosting program is what tells
  // us where to count (the two are different account sets).
  private static readonly TOKEN_PROGRAMS = new Set([
    'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  ]);

  /**
   * One page must hold the WHOLE set for the count to be reported. Measured on
   * live mints (2026-09-19): a just-signaled pump.fun token sits in the tens to
   * low hundreds of token accounts, so 1000 leaves ample room. Anything that
   * does not fit is reported as UNKNOWN instead of paged (see getHolderCount).
   */
  private static readonly HOLDER_PAGE_LIMIT = 1000;

  /** Hard deadline for the holder-count RPC calls (scans can be slower than a
   *  plain getAccountInfo; both measured under 150 ms, so this is pure slack). */
  private static readonly HOLDER_RPC_TIMEOUT_MS = 6000;

  /** In-flight scans. The scan is heavy on a 10 req/s Helius plan, so a burst of
   *  convergences must not turn into self-inflicted 429s. */
  private static holderScansInFlight = 0;
  private static readonly MAX_CONCURRENT_HOLDER_SCANS = 3;
  /**
   * Fetches token metadata using the Helius DAS API (getAsset).
   */
  public static async getTokenMetadata(mint: string): Promise<any> {
    const url = RpcPoolManager.getHeliusUrl();
    if (!url) {
      logger.warn('[HELIUS_PROVIDER] Helius RPC URL not configured');
      return null;
    }

    const start = Date.now();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'das-metadata',
          method: 'getAsset',
          params: { id: mint }
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json() as any;
      if (json.error) {
        throw new Error(`DAS error! code: ${json.error.code}, message: ${json.error.message}`);
      }

      HealthMonitor.recordResult('helius', true, Date.now() - start);
      return json.result;
    } catch (error: any) {
      logger.error(`[HELIUS_PROVIDER] Failed to fetch token metadata for ${mint}:`, error.message);
      MetricsCollector.incrementError('HELIUS_PROVIDER');
      HealthMonitor.recordResult('helius', false);
      return null;
    }
  }

  /**
   * Fetches token account info using standard getAccountInfo on Helius RPC.
   */
  public static async getTokenAccountInfo(mint: string): Promise<any> {
    const url = RpcPoolManager.getHeliusUrl();
    if (!url) {
      return null;
    }
    const start = Date.now();
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'get-account-info',
          method: 'getAccountInfo',
          params: [mint, { encoding: 'jsonParsed' }]
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json() as any;
      if (json.error) {
        throw new Error(`Helius RPC error: ${json.error.message}`);
      }

      HealthMonitor.recordResult('helius', true, Date.now() - start);
      return json.result?.value;
    } catch (error: any) {
      logger.error(`[HELIUS_PROVIDER] Failed to fetch token account info for ${mint}:`, error.message);
      MetricsCollector.incrementError('HELIUS_PROVIDER');
      HealthMonitor.recordResult('helius', false);
      return null;
    }
  }

  /**
   * Holder count read straight from the chain, in two calls:
   *   1. `getAccountInfo(mint)` → `owner` = the token program hosting the mint
   *      (SPL Token or Token-2022). Also proves the mint exists.
   *   2. `getProgramAccountsV2(owner, memcmp[0..32] = mint)` with an EMPTY
   *      dataSlice → one page of that mint's token accounts; `count` is the
   *      number of holders. One token account per holder is the same convention
   *      pump.fun/RugCheck used before they stopped reporting it.
   *
   * Two deliberate limits:
   *  - The plain `getProgramAccounts` is REFUSED by Helius on the token program
   *    ("Too many accounts requested … use getProgramAccountsV2 with
   *    pagination"), which is the only reason the V2 method is used.
   *  - A `paginationKey` in the response means the set did NOT fit one page. We
   *    then return undefined: `count` would be a page size presented as a total,
   *    and an invented holder count is worse for the trader than "N/A".
   *
   * Never throws (provider contract, same as the DAS methods above). Successful
   * counts are cached for a few minutes; failures never are, so a transient
   * error stays retryable.
   */
  public static async getHolderCount(mint: string): Promise<number | undefined> {
    const cached = CacheManager.holderCountCache.get(mint);
    if (cached !== undefined) return cached;

    const url = RpcPoolManager.getHeliusUrl();
    if (!url) return undefined;

    if (this.holderScansInFlight >= this.MAX_CONCURRENT_HOLDER_SCANS) return undefined;
    this.holderScansInFlight++;

    const start = Date.now();
    try {
      const mintInfo = await this.jsonRpc(url, 'getAccountInfo', [
        mint,
        { encoding: 'base64', dataSlice: { offset: 0, length: 0 } },
      ]);
      const owner: string | undefined = mintInfo?.result?.value?.owner;
      if (!owner || !this.TOKEN_PROGRAMS.has(owner)) return undefined;

      const page = await this.jsonRpc(url, 'getProgramAccountsV2', [
        owner,
        {
          filters: [{ memcmp: { offset: 0, bytes: mint } }],
          dataSlice: { offset: 0, length: 0 },
          limit: this.HOLDER_PAGE_LIMIT,
        },
      ]);
      const result = page?.result;
      if (!result || result.paginationKey) return undefined;

      const count = Number(result.count);
      if (!Number.isFinite(count) || count <= 0) return undefined;

      CacheManager.holderCountCache.set(mint, count);
      HealthMonitor.recordResult('helius', true, Date.now() - start);
      return count;
    } catch (error: any) {
      logger.debug(`[HELIUS_PROVIDER] Holder count failed for ${mint}: ${error.message}`);
      HealthMonitor.recordResult('helius', false);
      return undefined;
    } finally {
      this.holderScansInFlight--;
    }
  }

  /** POSTs one JSON-RPC call under a hard deadline. Throws on HTTP/JSON errors. */
  private static async jsonRpc(url: string, method: string, params: any[]): Promise<any> {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }),
      signal: AbortSignal.timeout(this.HOLDER_RPC_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    const json: any = await response.json();
    if (json.error) throw new Error(`${method} error: ${json.error.message || json.error.code}`);
    return json;
  }

  /**
   * Fetches priority fee estimates from Helius.
   */
  public static async getPriorityFeeEstimate(accountKeys: string[]): Promise<number> {
    const url = RpcPoolManager.getHeliusUrl();
    if (!url) {
      return 1000; // default micro-lamports fallback
    }

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'priority-fee',
          method: 'getPriorityFeeEstimate',
          params: [{
            accountKeys,
            options: { recommended: true }
          }]
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json() as any;
      if (json.error) {
        throw new Error(`Helius RPC error: ${json.error.message}`);
      }

      return json.result?.priorityFeeEstimate || 1000;
    } catch (error: any) {
      logger.warn('[HELIUS_PROVIDER] Failed to fetch priority fee estimate, using default:', error.message);
      return 1000;
    }
  }

  /**
   * Fetches enhanced transactions for a token/address to detect bundles or dev activity.
   */
  public static async getParsedTransactions(address: string, limit = 20): Promise<any[]> {
    const url = RpcPoolManager.getHeliusUrl();
    if (!url) {
      return [];
    }

    const apiKey = url.split('api-key=')[1]?.split('&')[0];
    if (!apiKey) {
      logger.warn('[HELIUS_PROVIDER] API key not found in Helius RPC URL');
      return [];
    }

    const start = Date.now();
    try {
      const apiUrl = `https://api-mainnet.helius-rpc.com/v0/addresses/${address}/transactions?api-key=${apiKey}&limit=${limit}`;
      const response = await fetch(apiUrl);
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json() as any[];
      HealthMonitor.recordResult('helius', true, Date.now() - start);
      return data;
    } catch (error: any) {
      logger.error(`[HELIUS_PROVIDER] Failed to fetch parsed transactions for ${address}:`, error.message);
      MetricsCollector.incrementError('HELIUS_PROVIDER');
      HealthMonitor.recordResult('helius', false);
      throw error;
    }
  }
}
