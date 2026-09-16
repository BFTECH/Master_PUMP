/**
 * QuoteSpend — ONE source of truth for "how much was paid" in a BUY event.
 * =============================================================================
 * Why this exists
 * ---------------
 * `solSpent` and `quoteSpent` used to be derived by two separate branches with
 * two names for the same magnitude:
 *
 *     quoteSpent = event.quoteSpent ?? event.baseAmount ?? 0;       // as paid
 *     solSpent   = quoteSymbol === USDC/USDT ? quoteSpent / price   // normalized
 *                                            : (event.baseAmount || 0);
 *
 * For a SOL quote the two branches read DIFFERENT inputs (`quoteSpent` vs
 * `baseAmount`), so the pair is only equal by coincidence of the producers. That
 * reads as an inconsistency (alerts showing one amount while conviction used
 * another) and it was repeatedly flagged as a bug by static review. Every
 * producer today sets `quoteSpent === baseAmount` for SOL, so no case was ever
 * affected — but the ambiguity is unnecessary, so it is collapsed here:
 * the amount paid is resolved ONCE, and `solSpent` is that same amount
 * expressed in SOL (identity for SOL quotes).
 */

import { getSolUsdPrice } from './solPrice';

/** Quote assets the pipeline models (mirrors FomoBuyEvent / BuyerInfo). */
export type QuoteSymbol = 'SOL' | 'USDC' | 'USDT';

export interface QuoteSpendInput {
  /** Amount spent in the quote asset, as reported by the source. */
  quoteSpent?: number;
  /** Legacy/fallback field: for the feed it already carries the quote amount. */
  baseAmount?: number;
  /** Quote asset of the swap ('SOL' when unknown). */
  quoteSymbol?: QuoteSymbol;
}

export interface ResolvedQuoteSpend {
  /** Amount paid, in the quote asset (SOL or USD stable), as reported. */
  quoteSpent: number;
  /** The SAME payment expressed in SOL — identity for SOL quotes. */
  solSpent: number;
  /** Quote asset actually used, defaulted to SOL when absent/unknown. */
  quoteSymbol: QuoteSymbol;
}

/** Stablecoins settled at ~$1: their amount is not a SOL amount. */
export function isUsdQuote(quoteSymbol: QuoteSymbol | undefined): boolean {
  return quoteSymbol === 'USDC' || quoteSymbol === 'USDT';
}

/**
 * Resolves the paid amount once, then normalizes it to SOL for conviction math.
 * `||` (not `??`) on purpose: a reported 0 means "no amount", so it falls back
 * to the other field instead of producing a zero-magnitude buyer.
 */
export function resolveQuoteSpend(input: QuoteSpendInput): ResolvedQuoteSpend {
  const quoteSymbol: QuoteSymbol = input.quoteSymbol || 'SOL';
  const quoteSpent = input.quoteSpent || input.baseAmount || 0;
  const solSpent = isUsdQuote(quoteSymbol) ? quoteSpent / getSolUsdPrice() : quoteSpent;
  return { quoteSpent, solSpent, quoteSymbol };
}
