import { logger } from '../../shared/logger';

export interface TokenInfo {
  marketCap: number;
  symbol?: string;
}

const PUMP_FUN_COIN_API = 'https://frontend-api-v3.pump.fun/coins';

/**
 * Fetches the current USD market cap (and symbol) for a Solana mint from
 * pump.fun's HTTP API — a plain REST call, NO Solana RPC. Falls back to the
 * main pipeline's Token collection when pump.fun doesn't know the mint
 * (e.g. Raydium/non-pump.fun tokens).
 */
export async function fetchTokenInfo(mint: string): Promise<TokenInfo> {
  try {
    const res = await fetch(`${PUMP_FUN_COIN_API}/${mint}`);
    if (res.ok) {
      const data: any = await res.json();
      if (data && typeof data.usd_market_cap === 'number' && data.usd_market_cap > 0) {
        return { marketCap: data.usd_market_cap, symbol: data.symbol || undefined };
      }
    }
  } catch (e: any) {
    logger.debug(`[FOMO_MC] pump.fun fetch failed for ${mint}: ${e.message}`);
  }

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
