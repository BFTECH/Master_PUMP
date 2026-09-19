import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { HeliusProvider } from '../../providers/HeliusProvider';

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
  name?: string;
  priceUsd?: number;
  liquidityUsd?: number;
  volume24h?: number;
  txns24h?: { buys: number; sells: number };
  holders?: number;     // UNKNOWN when provider has no holder count
  ageMs?: number;       // time since pair/coin creation (0 = unknown)
  source: 'pump.fun' | 'dexscreener' | 'token_collection' | 'unknown';

  // ── Safety-gate context (pump.fun only, zero RPC) ─────────────────────────
  // The deployer wallet, so the critical safety gate can check its reputation
  // without the legacy Token collection (which the retired ingestion used to
  // populate — today it is empty for new mints).
  creator?: string;
  // UI total supply (pump.fun tokens: 1e9 with 6 decimals). Saves the
  // SupplyResolver's DexScreener/RPC round-trip when present.
  totalSupply?: number;
  // TOKEN ACCOUNTS held by the protocol itself, not by any holder. The
  // bonding-curve vault (`associated_bonding_curve`) is the largest holder of
  // every pre-graduation token (99%+ at launch): counted as "bundled supply" it
  // dropped 84% of the tokens the gate saw (61 of 73, measured 2026-09-19).
  protocolTokenAccounts?: string[];
  // OWNER addresses of protocol vaults (bonding curve PDA, PumpSwap / Raydium
  // pool), to exclude a post-graduation pool vault by its owner.
  protocolOwners?: string[];
}

/** Backward-compatible alias (existing callers read marketCap/symbol). */
export interface TokenInfo {
  marketCap: number;
  symbol?: string;
  name?: string;
}

/**
 * Options for fetchTokenInfo. Everything in this module is a free REST lookup
 * EXCEPT the on-chain holder count, which is why that one is opt-in.
 */
export interface TokenInfoOptions {
  /**
   * Resolve holders from the chain when no REST provider has a count.
   *
   * OFF by default: it scans the mint's token program on Helius (~11 credits,
   * see HeliusProvider.getHolderCount) and fetchTokenInfo also runs on the ROI
   * tracker's hot path — hundreds of mints every 15-minute cycle, none of which
   * displays a holder count. It is enabled only where the number is shown: the
   * signal path (ConvergenceDetector → the alert's TOKEN evidence block).
   */
  holders?: boolean;
}

const PUMP_FUN_COIN_API = 'https://frontend-api-v3.pump.fun/coins';
const DEXSCREENER_TOKEN_API = 'https://api.dexscreener.com/latest/dex/tokens';
const RUGCHECK_TOKEN_API = 'https://api.rugcheck.xyz/v1/tokens';

// Fail-fast fetch so a hung provider can't stall the ROI tracker / crons.
function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(id));
}

/**
 * Fetches Token Intelligence evidence for a Solana mint. Resolution order:
 *   1. pump.fun (authoritative marketCap/symbol for pump.fun tokens)
 *   2. DexScreener (liquidity/volume/txns/age for the most-liquid pair)
 *   3. RugCheck (holder counts — currently answers 0 for everything, see below)
 *   4. the main pipeline's Token collection (fallback marketCap/symbol only).
 *
 * The three REST calls run in parallel with Promise.all to add zero latency.
 * The ONE RPC call this module can make (the on-chain holder count) is opt-in,
 * runs after them, and only when no free source answered — see
 * TokenInfoOptions.holders.
 */
export async function fetchTokenInfo(mint: string, opts: TokenInfoOptions = {}): Promise<TokenIntelligence> {
  const [pf, dex, rugHolders] = await Promise.all([
    fetchFromPumpFun(mint),
    fetchFromDexScreener(mint),
    fetchHoldersFromRugCheck(mint),
  ]);

  // Holders. Both REST sources are dead in practice: pump.fun removed
  // `holder_count` from its coin payload and RugCheck answers `totalHolders: 0`
  // for every mint, fresh pump.fun launches included (verified live
  // 2026-09-19) — so the alert line read "Holders: N/A" for every signal. The
  // chain is the only source left, and it is consulted only when a free source
  // did not answer AND the caller asked for it, so nothing costs RPC credits by
  // accident. Resolved once here, then shared by every branch below.
  const holders =
    pf?.holders ??
    rugHolders ??
    dex?.holders ??
    (opts.holders && config.fomoHoldersRpc ? await fetchHoldersFromHelius(mint) : undefined);

  if (pf) {
    // Merge: pump.fun stays authoritative for marketCap/symbol; DexScreener
    // fills liquidity, volume, txns; holders comes from whichever source had it.
    return {
      ...pf,
      liquidityUsd: dex?.liquidityUsd,
      volume24h: pf.volume24h ?? dex?.volume24h,
      txns24h: dex?.txns24h,
      holders,
      ageMs: pf.ageMs ?? dex?.ageMs,
      source: 'pump.fun',
    };
  }

  if (dex) {
    return {
      ...dex,
      holders,
    };
  }

  // 3. Token collection (main pipeline fallback)
  try {
    const Token = require('../../models/Token').default;
    const token = await Token.findOne({ mint }, { marketcap: 1, symbol: 1, name: 1 }).lean();
    if (token && token.marketcap && token.marketcap > 0) {
      return {
        marketCap: token.marketcap,
        symbol: token.symbol || undefined,
        name: token.name || undefined,
        holders,
        source: 'token_collection',
      };
    }
  } catch (e: any) {
    logger.debug(`[FOMO_MC] Token fallback failed for ${mint}: ${e.message}`);
  }

  return { marketCap: 0, holders, source: 'unknown' };
}

async function fetchFromPumpFun(mint: string): Promise<TokenIntelligence | null> {
  try {
    const res = await fetchWithTimeout(`${PUMP_FUN_COIN_API}/${mint}`, 4000);
    if (res.ok) {
      const data: any = await res.json();
      if (data && typeof data.usd_market_cap === 'number' && data.usd_market_cap > 0) {
        const holders = Number(data.holder_count);
        // pump.fun tokens are minted with 6 decimals; `total_supply` is raw units.
        const rawSupply = Number(data.total_supply);
        const totalSupply = Number.isFinite(rawSupply) && rawSupply > 0 ? rawSupply / 1e6 : undefined;
        const isAddr = (v: unknown): v is string => typeof v === 'string' && v.length >= 32;
        const protocolTokenAccounts = [data.associated_bonding_curve].filter(isAddr);
        const protocolOwners = [data.bonding_curve, data.pool_address, data.raydium_pool, data.pump_swap_pool].filter(isAddr);
        return {
          marketCap: data.usd_market_cap,
          symbol: data.symbol || undefined,
          name: data.name || undefined,
          priceUsd: Number(data.price_usd) || undefined,
          volume24h: Number(data.volume_24h) || undefined,
          holders: Number.isFinite(holders) && holders > 0 ? holders : undefined,
          ageMs: data.created_timestamp
            ? Math.max(0, Date.now() - new Date(data.created_timestamp).getTime())
            : undefined,
          source: 'pump.fun',
          creator: isAddr(data.creator) ? data.creator : undefined,
          totalSupply,
          protocolTokenAccounts: protocolTokenAccounts.length ? protocolTokenAccounts : undefined,
          protocolOwners: protocolOwners.length ? protocolOwners : undefined,
        };
      }
    }
  } catch (e: any) {
    logger.debug(`[FOMO_MC] pump.fun fetch failed for ${mint}: ${e.message}`);
  }
  return null;
}

/**
 * RugCheck holders lookup. Free, fast REST endpoint without RPC cost.
 */
async function fetchHoldersFromRugCheck(mint: string): Promise<number | undefined> {
  try {
    const res = await fetchWithTimeout(`${RUGCHECK_TOKEN_API}/${mint}/report`, 2500);
    if (!res.ok) return undefined;
    const data: any = await res.json();
    const count = Number(data?.totalHolders);
    return Number.isFinite(count) && count > 0 ? count : undefined;
  } catch (e: any) {
    logger.debug(`[FOMO_MC] RugCheck holders fetch failed for ${mint}: ${e.message}`);
    return undefined;
  }
}

/**
 * Holder count from the chain, via HeliusProvider (mint → its token program →
 * one page of that program's accounts for the mint). Never throws: an unknown
 * count is `undefined`, which the alert renders as "N/A". A partial or invented
 * number would be silently wrong, which is what this module exists to avoid.
 */
async function fetchHoldersFromHelius(mint: string): Promise<number | undefined> {
  try {
    return await HeliusProvider.getHolderCount(mint);
  } catch (e: any) {
    logger.debug(`[FOMO_MC] on-chain holder count failed for ${mint}: ${e.message}`);
    return undefined;
  }
}

/**
 * DexScreener token lookup. Picks the most-liquid pair for token-level facts
 * (marketCap/fdv are identical across pairs; liquidity/volume/txns/age come
 * from that most-liquid pair). Falls back to `fdv` when `marketCap` is missing.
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
      name: pair?.baseToken?.name || undefined,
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
