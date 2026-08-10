/**
 * SolanaTrackerClient.ts
 * Lightweight client for the Solana Tracker Data API.
 * Fetches Pump.fun bonding curve state, pool data, and risk scores.
 *
 * Free tier: 2,500 req/month, 3 req/sec
 * API key: https://www.solanatracker.io/account/data-api
 * Docs: https://www.solanatracker.io/pumpfun-api
 */
import { logger } from '../shared/logger';

const BASE_URL = 'https://data.solanatracker.io';

export interface BondingCurveData {
  mint: string;
  symbol: string;
  name: string;
  /** Bonding curve progress percentage (0-100). Derived from pool reserves. */
  curveProgress: number | null;
  /** Whether the bonding curve is complete (graduated) */
  curveComplete: boolean;
  /** Current market cap in USD */
  marketCap: number;
  /** Current liquidity in USD */
  liquidity: number;
  /** Number of holders */
  holders: number;
  /** Risk score 1-10 (10 = highest risk) */
  riskScore: number | null;
  /** Whether the token has graduated to Raydium */
  graduated: boolean;
  /** Pool data for the bonding curve pool */
  bondingPool?: {
    poolAddress: string;
    baseReserve: number;
    quoteReserve: number;
    progress: number;
  };
  /** Raw API response for debugging */
  raw?: any;
}

interface SolanaTrackerTokenResponse {
  token?: {
    mint: string;
    symbol: string;
    name: string;
    price?: number;
    marketCap?: number;
    liquidity?: number;
    holders?: number;
    risk?: { score?: number };
    pools?: Array<{
      poolId: string;
      dex?: string;
      program?: string;
      baseReserve?: number;
      quoteReserve?: number;
      progress?: number;
    }>;
  };
  pools?: Array<{
    poolId: string;
    dex?: string;
    program?: string;
    baseReserve?: number;
    quoteReserve?: number;
    progress?: number;
  }>;
}

class SolanaTrackerClientService {
  private apiKey: string | null = null;
  private cache = new Map<string, { data: BondingCurveData; ts: number }>();
  private cacheTTL = 30_000; // 30 seconds
  private requestCount = 0;
  private rateLimitDelay = 350; // ~3 req/sec for free tier

  setApiKey(key: string) {
    this.apiKey = key;
  }

  private async rateLimitedFetch(url: string): Promise<any> {
    if (!this.apiKey) {
      throw new Error('SolanaTrackerClient: API key not set. Get one at https://www.solanatracker.io/account/data-api');
    }

    this.requestCount++;
    const resp = await fetch(url, {
      headers: { 'accept': 'application/json', 'x-api-key': this.apiKey },
      signal: AbortSignal.timeout(10_000),
    });

    if (resp.status === 429) {
      logger.warn('[SOLANA_TRACKER] Rate limited (429). Consider upgrading plan.');
      await new Promise(r => setTimeout(r, 2000));
      throw new Error('Rate limited');
    }

    if (!resp.ok) {
      throw new Error(`SolanaTracker API error ${resp.status}: ${await resp.text().catch(() => '')}`);
    }

    return resp.json();
  }

  /**
   * Fetches bonding curve and token data for a single mint.
   */
  async getTokenData(mint: string): Promise<BondingCurveData | null> {
    // Check cache
    const cached = this.cache.get(mint);
    if (cached && Date.now() - cached.ts < this.cacheTTL) {
      return cached.data;
    }

    try {
      // Respect rate limit
      await new Promise(r => setTimeout(r, this.rateLimitDelay));

      const raw = await this.rateLimitedFetch(`${BASE_URL}/tokens/${mint}`) as SolanaTrackerTokenResponse;

      const token = raw.token || {};
      const pools: any[] = token.pools || raw.pools || [];

      // Detect if Raydium exists
      const bondingPool = pools.find((p: any) => 
        p.dex === 'pumpfun' || p.dex === 'raydium'
      );

      const data: BondingCurveData = {
        mint: token.mint || mint,
        symbol: token.symbol || '?',
        name: token.name || '?',
        curveProgress: bondingPool?.progress ?? null,
        curveComplete: bondingPool?.progress != null ? bondingPool.progress >= 100 : false,
        marketCap: token.marketCap || 0,
        liquidity: token.liquidity || 0,
        holders: token.holders || 0,
        riskScore: (token as any).risk?.score ?? null,
        graduated: !!pools.some((p: any) => p.dex === 'raydium' || p.program?.includes('whirlpool')),
        hasBondingCurve: !!bondingPool,
        bondingCurveProgress: 0,
        bondingPool: bondingPool ? {
          poolAddress: bondingPool.poolId,
          baseReserve: bondingPool.baseReserve || 0,
          quoteReserve: bondingPool.quoteReserve || 0,
          progress: bondingPool.progress || 0,
        } : undefined,
        raw,
      };

      this.cache.set(mint, { data, ts: Date.now() });
      return data;
    } catch (err: any) {
      logger.error(`[SOLANA_TRACKER] Failed to fetch token ${mint}: ${err.message}`);
      return null;
    }
  }

  /**
   * Fetches bonding curve data for multiple tokens in a single batch call.
   * Uses the POST /tokens/multi endpoint (up to 20 tokens per call).
   */
  async getTokensData(mints: string[]): Promise<Map<string, BondingCurveData>> {
    const results = new Map<string, BondingCurveData>();
    const uncached: string[] = [];

    for (const mint of mints) {
      const cached = this.cache.get(mint);
      if (cached && Date.now() - cached.ts < this.cacheTTL) {
        results.set(mint, cached.data);
      } else {
        uncached.push(mint);
      }
    }

    // Fetch uncached in batches of 20
    for (let i = 0; i < uncached.length; i += 20) {
      const batch = uncached.slice(i, i + 20);
      try {
        await new Promise(r => setTimeout(r, this.rateLimitDelay));
        const raw = await this.rateLimitedFetch(`${BASE_URL}/tokens/multi`);
        // The multi endpoint takes POST with body; for now, individual fetches
        for (const mint of batch) {
          const data = await this.getTokenData(mint);
          if (data) results.set(mint, data);
        }
      } catch (err: any) {
        logger.error(`[SOLANA_TRACKER] Batch fetch error: ${err.message}`);
      }
    }

    return results;
  }

  getStats() {
    return {
      requestCount: this.requestCount,
      cacheSize: this.cache.size,
      apiKeySet: !!this.apiKey,
    };
  }
}

export const SolanaTrackerClient = new SolanaTrackerClientService();
