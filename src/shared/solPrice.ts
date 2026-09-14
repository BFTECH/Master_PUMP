/**
 * SolPrice — live SOL/USD price with in-memory cache.
 * =============================================================================
 * Replaces the static $145 hardcoded conversion for USDC/USDT → SOL-equivalent.
 *
 * HOW IT WORKS:
 *   - First call to getSolUsdPrice() kicks off a background fetch and schedules
 *     a refresh every config.solPriceRefreshMs (default 10 min).
 *   - Providers are tried in order: CoinGecko (no key) → Coinbase (no key).
 *     Jupiter's price API did not respond from this VPS, so it's excluded.
 *   - On failure the previous cached price is kept, and the config fallback
 *     (SOL_USD_PRICE, default 145) is used only until the first successful
 *     fetch. The system never hard-fails because of a price lookup.
 *   - The interval is .unref()'d so short-lived scripts can still exit.
 */

import { logger } from './logger';
import { config } from './config';

interface SolPriceProvider {
  name: string;
  url: string;
  parse: (json: any) => number | null;
}

const PROVIDERS: SolPriceProvider[] = [
  {
    name: 'CoinGecko',
    url: 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
    parse: (j: any) => {
      const v = j?.solana?.usd;
      return typeof v === 'number' && v > 0 ? v : null;
    },
  },
  {
    name: 'Coinbase',
    url: 'https://api.coinbase.com/v2/prices/SOL-USD/spot',
    parse: (j: any) => {
      const v = parseFloat(j?.data?.amount);
      return Number.isFinite(v) && v > 0 ? v : null;
    },
  },
];

let cachedPrice: number = config.solUsdPrice;
let lastUpdatedAt = 0;
let lastError: string | null = null;
let refreshTimer: NodeJS.Timeout | null = null;

/** Returns the latest known SOL/USD price (sync, never throws). */
export function getSolUsdPrice(): number {
  ensureStarted();
  return cachedPrice;
}

/** Observability hook — current price, last update time and last error. */
export function getSolPriceStatus(): { price: number; lastUpdatedAt: number; lastError: string | null } {
  return { price: cachedPrice, lastUpdatedAt, lastError };
}

async function refresh(): Promise<void> {
  if (typeof fetch !== 'function') {
    lastError = 'Global fetch is not available in current Node runtime';
    logger.warn(`[SOL_PRICE] fetch is not defined in this runtime — keeping cached price $${cachedPrice.toFixed(2)}`);
    return;
  }
  for (const provider of PROVIDERS) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(provider.url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (!res.ok) continue;
      const json = await res.json() as any;
      const price = provider.parse(json);
      if (price === null) continue;
      cachedPrice = price;
      lastUpdatedAt = Date.now();
      lastError = null;
      logger.info(`[SOL_PRICE] Updated SOL/USD → $${price.toFixed(2)} (source: ${provider.name})`);
      return;
    } catch {
      // try next provider
    }
  }
  lastError = 'All SOL price providers failed';
  logger.warn(`[SOL_PRICE] All providers failed — keeping cached price $${cachedPrice.toFixed(2)}`);
}

function ensureStarted(): void {
  if (refreshTimer) return;
  refresh().catch(() => {});
  refreshTimer = setInterval(() => {
    refresh().catch(() => {});
  }, config.solPriceRefreshMs);
  if (typeof (refreshTimer as any).unref === 'function') (refreshTimer as any).unref();
}