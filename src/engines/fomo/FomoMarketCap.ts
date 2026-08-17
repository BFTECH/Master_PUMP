import { logger } from '../../shared/logger';

/**
 * Token Intelligence evidence — a structure of FACTS about the token at the
 * moment of the signal, not a score. Fields are UNKNOWN (undefined) when the
 * provider does not expose them; we never invent values.
 *
 * FOMO = EVENT SOURCE · Token Intelligence = TOKEN QUALITY (evidence only).
 */
export interface TokenIntelligence {
  marketCap: number;
  symbol?: string;
  priceUsd?: number;
  liquidityUsd?: number;
  volume24h?: number;
  txns24h?: { buys: number; sells: number };
  holders?: number;     // UNKNOWN when provider has no holder count
  ageMs?: number;       // time since pair/coin creation (0 = unknown)
  source: 'pump.fun' | 'dexscreener' | 'token_collection' | 'unknown';
}

/** Backward-compatible alias (existing callers read marketCap/symbol). */
export interface TokenInfo {
  marketCap: number;
  symbol?: string;
}

const PUMP_FUN_COIN_API = 'https://frontend-api-v3.pump.fun/coins';
const DEXSCREENER_TOKEN_API = 'https://api.dexscreener.com/latest/dex/tokens';

// Fail-fast fetch so a hung provider can't stall the ROI tracker / crons.
function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(id));
}

/**
 * Fetches the current USD market cap (and symbol) for a Solana mint — plain
 * REST calls, NO Solana RPC. Resolution order:
 *   1. pump.fun (authoritative for pump.fun tokens)
 *   2. DexScreener (non-pump.fun tokens: Raydium/Orca/etc.)
 *   3. the main pipeline's Token collection
 *
 * Returns a TokenIntelligence evidence structure; any field the provider does
 * not expose is left undefined (UNKNOWN) rather than fabricated.
 */
export async function fetchTokenInfo(mint: string): Promise<TokenIntelligence> {
  // 1. pump.fun
  try {
    const res = await fetchWithTimeout(`${PUMP_FUN_COIN_API}/${mint}`, 8000);
    if (res.ok) {
      const data: any = await res.json();
      if (data && typeof data.usd_market_cap === 'number' && data.usd_market_cap > 0) {
        const holders = Number(data.holder_count);
        return {
          marketCap: data.usd_market_cap,
          symbol: data.symbol || undefined,
          priceUsd: Number(data.price_usd) || undefined,
          volume24h: Number(data.volume_24h) || undefined,
          holders: Number.isFinite(holders) && holders > 0 ? holders : undefined,
          ageMs: data.created_timestamp
            ? Math.max(0, Date.now() - new Date(data.created_timestamp).getTime())
            : undefined,
          source: 'pump.fun',
        };
      }
    }
  } catch (e: any) {
    logger.debug(`[FOMO_MC] pump.fun fetch failed for ${mint}: ${e.message}`);
  }

  // 2. DexScreener (non-pump.fun tokens)
  const dex = await fetchFromDexScreener(mint);
  if (dex) return dex;

  // 3. Token collection (main pipeline fallback)
  try {
    const Token = require('../../models/Token').default;
    const token = await Token.findOne({ mint }, { marketcap: 1, symbol: 1 }).lean();
    if (token && token.marketcap && token.marketcap > 0) {
      return {
        marketCap: token.marketcap,
        symbol: token.symbol || undefined,
        source: 'token_collection',
      };
    }
  } catch (e: any) {
    logger.debug(`[FOMO_MC] Token fallback failed for ${mint}: ${e.message}`);
  }

  return { marketCap: 0, source: 'unknown' };
}

/**
 * DexScreener token lookup. Picks the most liquid pair for token-level facts
 * (marketCap/fdv are identical across pairs; liquidity/volume/age come from
 * that most-liquid pair). Falls back to `fdv` when `marketCap` is missing/zero.
 */
async function fetchFromDexScreener(mint: string): Promise<TokenIntelligence | null> {
  try {
    const res = await fetchWithTimeout(`${DEXSCREENER_TOKEN_API}/${mint}`, 8000);
    if (!res.ok) return null;
    const data: any = await res.json();
    const pairs: any[] = data?.pairs || [];
    if (pairs.length === 0) return null;

    const pair = pairs.reduce((best: any, p: any) => {
      const bestLiq = Number(best?.liquidity?.usd) || 0;
      const pLiq = Number(p?.liquidity?.usd) || 0;
      return pLiq > bestLiq ? p : best;
    }, pairs[0]);

    const mc = Number(pair?.marketCap) || Number(pair?.fdv) || 0;
    if (mc <= 0) return null;

    const txns = pair?.txns?.h24;
    const ageMs = pair?.pairCreatedAt
      ? Math.max(0, Date.now() - new Date(pair.pairCreatedAt).getTime())
      : undefined;

    return {
      marketCap: mc,
      symbol: pair?.baseToken?.symbol || undefined,
      priceUsd: Number(pair?.priceUsd) || undefined,
      liquidityUsd: Number(pair?.liquidity?.usd) || undefined,
      volume24h: Number(pair?.volume?.h24) || undefined,
      txns24h: txns
        ? { buys: Number(txns.buys) || 0, sells: Number(txns.sells) || 0 }
        : undefined,
      holders: undefined, // DexScreener API does not expose holder counts
      ageMs,
      source: 'dexscreener',
    };
  } catch (e: any) {
    logger.debug(`[FOMO_MC] DexScreener fetch failed for ${mint}: ${e.message}`);
    return null;
  }
}
