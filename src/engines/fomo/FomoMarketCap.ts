import { logger } from '../../shared/logger';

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
 */
export async function fetchTokenInfo(mint: string): Promise<TokenInfo> {
  // 1. pump.fun
  try {
    const res = await fetchWithTimeout(`${PUMP_FUN_COIN_API}/${mint}`, 8000);
    if (res.ok) {
      const data: any = await res.json();
      if (data && typeof data.usd_market_cap === 'number' && data.usd_market_cap > 0) {
        return { marketCap: data.usd_market_cap, symbol: data.symbol || undefined };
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
      return { marketCap: token.marketcap, symbol: token.symbol || undefined };
    }
  } catch (e: any) {
    logger.debug(`[FOMO_MC] Token fallback failed for ${mint}: ${e.message}`);
  }

  return { marketCap: 0 };
}

/**
 * DexScreener token lookup. `marketCap`/`fdv` are token-level (identical across
 * pairs), so we just pick the most liquid pair for the symbol. Falls back to
 * `fdv` when `marketCap` is missing/zero.
 */
async function fetchFromDexScreener(mint: string): Promise<TokenInfo | null> {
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
    return { marketCap: mc, symbol: pair?.baseToken?.symbol || undefined };
  } catch (e: any) {
    logger.debug(`[FOMO_MC] DexScreener fetch failed for ${mint}: ${e.message}`);
    return null;
  }
}
