/**
 * attributionCore.ts — Pure, testable core of the FOMO identity attribution V2.
 *
 * Architectural rule:
 *     FomoIdentity       = AUTHORITY  (source of truth)
 *     IdentityCorrelation = EVIDENCE  (on-chain, explainable, cumulative)
 *
 * This module contains NO network I/O and NO MongoDB access so it can be unit
 * tested in isolation. The `SolanaTradeAttributionEngine` orchestrates the I/O
 * and delegates decisions to the pure functions here.
 */

import { SWAP_PROGRAMS, TOKEN_PROGRAMS } from './StrictBuyDetector';

// ─── Quote mints ─────────────────────────────────────────────────────────────
// These are the only "base asset" mints the system recognises as quote legs.
// Derived from the constants already used by SolanaTradeAttributionEngine and
// StrictBuyDetector (wrapped SOL / USDC / USDT).
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

const QUOTE_MINTS = new Set<string>([SOL_MINT, USDC_MINT, USDT_MINT]);

export function isQuoteMint(mint: string): boolean {
  return Boolean(mint) && QUOTE_MINTS.has(mint);
}

export function getQuoteSymbol(mint?: string | null): 'SOL' | 'USDC' | 'USDT' | 'UNKNOWN' {
  if (!mint) return 'UNKNOWN';
  if (mint === SOL_MINT) return 'SOL';
  if (mint === USDC_MINT) return 'USDC';
  if (mint === USDT_MINT) return 'USDT';
  return 'UNKNOWN';
}

// ─── Scoring weights (documented, tunable) ──────────────────────────────────
// Composite trade match: token mint is a HARD gate (not weighted), then the
// weights below sum to 1.0.
export const MATCH_WEIGHTS = {
  direction: 0.25,
  inputAmount: 0.30,
  outputAmount: 0.30,
  timeProximity: 0.15,
} as const;
// Single-leg (degraded) matches are naturally penalised: the missing leg's
// 0.30 weight is simply not awarded, capping a perfect single-leg match at 0.70.
// No additional discount is applied; the `degraded` flag is recorded as evidence.

// Wallet candidate score: direction/quote/token deltas must be coherent; the
// weights below sum to 1.0. Excluded candidates (pool/vault/program/feepayer)
// are never selected regardless of score.
export const CANDIDATE_WEIGHTS = {
  direction: 0.30,
  tokenDelta: 0.30,
  quoteDelta: 0.25,
  notExcluded: 0.10,
  signer: 0.05,
} as const;

// ─── Types ───────────────────────────────────────────────────────────────────

export type SwapDirection = 'BUY' | 'SELL' | 'UNKNOWN';

export interface EventLegs {
  inTokenAddress: string;
  outTokenAddress: string;
  inHumanAmount: number;
  outHumanAmount: number;
}

export interface LegAnalysis {
  valid: boolean;
  bothQuotes: boolean;         // SOL<->USDC/USDT: nothing to attribute
  direction: SwapDirection;
  tokenAddress: string | null;
  quoteAddress: string | null;
  quoteSymbol?: 'SOL' | 'USDC' | 'USDT' | 'UNKNOWN';
  tokenAmount: number;         // human amount of the token leg
  quoteAmount: number;         // human amount of the quote leg
  hasTokenLeg: boolean;
  hasQuoteLeg: boolean;
  reason: string;
}

export interface AttributionConfig {
  poolCandidates: number;
  timeWindowMs: number;
  amountTolerance: number;
  minMatchScore: number;
  matchMargin: number;
  minCandidateScore: number;
  candidateMargin: number;
  minEvents: number;
  minTokens: number;
  highConfidenceThreshold: number;
}

export interface TradeCandidate {
  txHash: string;
  pool: string;
  fromToken: string;
  toToken: string;
  fromAmount: number;
  toAmount: number;
  blockTimestamp: number;      // epoch ms
}

export interface TradeMatchResult {
  matched: boolean;
  ambiguous: boolean;
  txHash: string | null;
  pool: string | null;
  score: number;
  degraded: boolean;           // true when one leg was unavailable
  reasons: string[];
}

export interface CandidateWallet {
  wallet: string;
  tokenDelta: number;
  quoteDelta: number;
  direction: SwapDirection;
  excluded: boolean;
  exclusionReason: string | null;
  isSigner: boolean;
  isFeePayer: boolean;
  score: number;
  reasons: string[];
}

export type CorrelationStatus =
  | 'UNKNOWN' | 'CANDIDATE' | 'CORRELATED' | 'CORRELATED_HIGH_CONFIDENCE'
  | 'VERIFIED' | 'CONFLICT';

export interface EvidenceVector {
  signature: string;
  token: string;
  timestamp: number;
  matchScore: number;
  walletScore: number;
}

export interface CandidateAccumulator {
  wallet: string;
  matchedTradeEvents: string[];   // event ids
  evidences: EvidenceVector[];
  aggregateConfidence: number;
  firstMatchAt: number;
  lastMatchAt: number;
}

export interface AccumulationSummary {
  candidates: CandidateAccumulator[];
  bestWallet: string;
  distinctSignatures: number;
  distinctTokens: number;
  aggregateConfidence: number;
}

export interface GroundTruthInfo {
  wallet: string;
  previousWallets: string[];
}

// ─── Leg analysis ────────────────────────────────────────────────────────────

export function analyzeLegs(e: EventLegs): LegAnalysis {
  const inQuote = isQuoteMint(e.inTokenAddress);
  const outQuote = isQuoteMint(e.outTokenAddress);

  if (inQuote && outQuote) {
    return {
      valid: false, bothQuotes: true, direction: 'UNKNOWN',
      tokenAddress: null, quoteAddress: null,
      tokenAmount: 0, quoteAmount: 0,
      hasTokenLeg: false, hasQuoteLeg: false, reason: 'BOTH_QUOTES',
    };
  }

  if (!inQuote && !outQuote) {
    // token <-> token (Jupiter route): no recognisable quote leg.
    return {
      valid: true, bothQuotes: false, direction: 'UNKNOWN',
      tokenAddress: e.inTokenAddress, quoteAddress: null,
      tokenAmount: e.inHumanAmount, quoteAmount: e.outHumanAmount,
      hasTokenLeg: e.inHumanAmount > 0, hasQuoteLeg: false, reason: 'NO_QUOTE_LEG',
    };
  }

  if (inQuote) {
    // BUY: quote -> token
    const quoteSymbol = getQuoteSymbol(e.inTokenAddress);
    return {
      valid: true, bothQuotes: false, direction: 'BUY',
      tokenAddress: e.outTokenAddress, quoteAddress: e.inTokenAddress,
      quoteSymbol: quoteSymbol === 'UNKNOWN' ? undefined : quoteSymbol,
      tokenAmount: e.outHumanAmount, quoteAmount: e.inHumanAmount,
      hasTokenLeg: e.outHumanAmount > 0, hasQuoteLeg: e.inHumanAmount > 0, reason: 'OK',
    };
  }

  // SELL: token -> quote
  const quoteSymbol = getQuoteSymbol(e.outTokenAddress);
  return {
    valid: true, bothQuotes: false, direction: 'SELL',
    tokenAddress: e.inTokenAddress, quoteAddress: e.outTokenAddress,
    quoteSymbol: quoteSymbol === 'UNKNOWN' ? undefined : quoteSymbol,
    tokenAmount: e.inHumanAmount, quoteAmount: e.outHumanAmount,
    hasTokenLeg: e.inHumanAmount > 0, hasQuoteLeg: e.outHumanAmount > 0, reason: 'OK',
  };
}

function relError(a: number, b: number): number {
  const denom = Math.max(Math.abs(a), Math.abs(b), 1e-9);
  return Math.abs(a - b) / denom;
}

function withinTolerance(a: number, b: number, tolerance: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return relError(a, b) <= tolerance;
}

// ─── Composite trade matcher ────────────────────────────────────────────────

function scoreTrade(
  legs: LegAnalysis,
  t: TradeCandidate,
  eventTimeMs: number,
  cfg: AttributionConfig,
): { trade: TradeCandidate; score: number; degraded: boolean; reasons: string[] } | null {
  if (!legs.valid || !legs.tokenAddress) return null;
  const reasons: string[] = [];

  // HARD GATE 1: token mint must be a leg of this trade.
  const tokenIsFrom = t.fromToken === legs.tokenAddress;
  const tokenIsTo = t.toToken === legs.tokenAddress;
  if (!tokenIsFrom && !tokenIsTo) return null;

  // HARD GATE 2: direction must match the quote/token flow.
  if (legs.direction === 'BUY') {
    if (!tokenIsTo || !legs.quoteAddress || t.fromToken !== legs.quoteAddress) {
      return null; // direction mismatch (hard)
    }
  } else if (legs.direction === 'SELL') {
    if (!tokenIsFrom || !legs.quoteAddress || t.toToken !== legs.quoteAddress) {
      return null;
    }
  }
  // direction UNKNOWN: no direction gate (token<->token).

  // Map event in/out to GT from/to (in↔from, out↔to in both directions).
  const eventInAmount = legs.direction === 'BUY' ? legs.quoteAmount : legs.tokenAmount;
  const eventOutAmount = legs.direction === 'BUY' ? legs.tokenAmount : legs.quoteAmount;
  const hasInput = eventInAmount > 0;
  const hasOutput = eventOutAmount > 0;

  const inputWithin = withinTolerance(eventInAmount, t.fromAmount, cfg.amountTolerance);
  const outputWithin = withinTolerance(eventOutAmount, t.toAmount, cfg.amountTolerance);

  // HARD GATE 3: both legs must match when both exist; otherwise degrade.
  let degraded = false;
  if (hasInput && hasOutput) {
    if (!inputWithin || !outputWithin) return null;
  } else if (hasInput) {
    if (!inputWithin) return null;
    degraded = true;
    reasons.push('MISSING_OUTPUT_LEG');
  } else if (hasOutput) {
    if (!outputWithin) return null;
    degraded = true;
    reasons.push('MISSING_INPUT_LEG');
  } else {
    return null;
  }

  const inputScore = hasInput
    ? Math.max(0, 1 - relError(eventInAmount, t.fromAmount) / cfg.amountTolerance)
    : 0;
  const outputScore = hasOutput
    ? Math.max(0, 1 - relError(eventOutAmount, t.toAmount) / cfg.amountTolerance)
    : 0;
  const timeProximity = Math.max(0, 1 - Math.abs(t.blockTimestamp - eventTimeMs) / cfg.timeWindowMs);
  const directionScore = legs.direction === 'UNKNOWN' ? 0.5 : 1.0;

  let score =
    MATCH_WEIGHTS.direction * directionScore +
    MATCH_WEIGHTS.inputAmount * inputScore +
    MATCH_WEIGHTS.outputAmount * outputScore +
    MATCH_WEIGHTS.timeProximity * timeProximity;

  return { trade: t, score, degraded, reasons };
}

export function matchTrade(
  legs: LegAnalysis,
  trades: TradeCandidate[],
  eventTimeMs: number,
  cfg: AttributionConfig,
): TradeMatchResult {
  if (!legs.valid || !legs.tokenAddress) {
    return { matched: false, ambiguous: false, txHash: null, pool: null, score: 0, degraded: false, reasons: ['INVALID_LEGS'] };
  }

  const scored = trades
    .map((t) => scoreTrade(legs, t, eventTimeMs, cfg))
    .filter((r): r is NonNullable<typeof r> => r !== null);

  if (scored.length === 0) {
    return { matched: false, ambiguous: false, txHash: null, pool: null, score: 0, degraded: false, reasons: ['NO_TRADE_PASSED_GATES'] };
  }

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1];

  if (best.score < cfg.minMatchScore) {
    return { matched: false, ambiguous: false, txHash: null, pool: null, score: best.score, degraded: best.degraded, reasons: ['BELOW_MIN_SCORE', ...best.reasons] };
  }

  // Ambiguity: if two candidates are nearly tied, prefer UNMATCHED over a wrong wallet.
  if (second && best.score - second.score < cfg.matchMargin) {
    return { matched: false, ambiguous: true, txHash: null, pool: null, score: best.score, degraded: best.degraded, reasons: ['AMBIGUOUS_TOP_SCORES'] };
  }

  return { matched: true, ambiguous: false, txHash: best.trade.txHash, pool: best.trade.pool, score: best.score, degraded: best.degraded, reasons: best.reasons };
}

// ─── Wallet attribution (direction-aware) ───────────────────────────────────

function num(v: any): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function keyOf(account: any): string {
  if (typeof account === 'string') return account;
  if (account && typeof account.pubkey === 'string') return account.pubkey;
  if (account && account.pubkey && typeof account.pubkey.toBase58 === 'function') return account.pubkey.toBase58();
  return String(account ?? '');
}

export function attributeWallets(
  tx: any,
  legs: LegAnalysis,
  cfg: AttributionConfig,
): { candidates: CandidateWallet[]; allCandidates: CandidateWallet[]; ambiguous: boolean } {
  const all: CandidateWallet[] = [];

  if (!tx || !tx.meta || tx.meta.err || !legs.valid || !legs.tokenAddress) {
    return { candidates: [], allCandidates: [], ambiguous: false };
  }

  const preToken = tx.meta.preTokenBalances || [];
  const postToken = tx.meta.postTokenBalances || [];
  const preBalances = tx.meta.preBalances || [];
  const postBalances = tx.meta.postBalances || [];
  const accountKeys = tx.transaction?.message?.accountKeys || [];

  // Token deltas (owner → pre/post human amount) for the target mint.
  const tokenPre = new Map<string, number>();
  const tokenPost = new Map<string, number>();
  const owners = new Set<string>();
  for (const b of preToken) if (b.mint === legs.tokenAddress) { tokenPre.set(b.owner, num(b.uiTokenAmount?.uiAmount)); owners.add(b.owner); }
  for (const b of postToken) if (b.mint === legs.tokenAddress) { tokenPost.set(b.owner, num(b.uiTokenAmount?.uiAmount)); owners.add(b.owner); }

  // Quote deltas. SOL uses lamports (per account index); other quotes use token balances.
  const quotePre = new Map<string, number>();
  const quotePost = new Map<string, number>();
  const quoteIsSol = legs.quoteAddress === SOL_MINT;
  if (legs.quoteAddress) {
    if (quoteIsSol) {
      accountKeys.forEach((k: any, idx: number) => {
        const owner = keyOf(k);
        if (preBalances[idx] !== undefined) quotePre.set(owner, Number(preBalances[idx]) / 1e9);
        if (postBalances[idx] !== undefined) quotePost.set(owner, Number(postBalances[idx]) / 1e9);
      });
    } else {
      for (const b of preToken) if (b.mint === legs.quoteAddress) quotePre.set(b.owner, num(b.uiTokenAmount?.uiAmount));
      for (const b of postToken) if (b.mint === legs.quoteAddress) quotePost.set(b.owner, num(b.uiTokenAmount?.uiAmount));
    }
  }

  // Signer / fee-payer sets (fee payer = account index 0).
  const signerSet = new Set<string>();
  accountKeys.forEach((k: any) => {
    if (k && typeof k === 'object' && k.signer) signerSet.add(keyOf(k));
  });
  const feePayer = accountKeys.length > 0 ? keyOf(accountKeys[0]) : null;

  const expectedToken = legs.tokenAmount;

  for (const owner of owners) {
    const pre = tokenPre.get(owner) ?? 0;
    const post = tokenPost.get(owner) ?? 0;
    const tokenDelta = post - pre;
    if (tokenDelta === 0) continue;

    const quoteDelta = (quotePost.get(owner) ?? 0) - (quotePre.get(owner) ?? 0);
    const reasons: string[] = [];
    let excluded = false;
    let exclusionReason: string | null = null;

    // Exclusion: AMM/DLMM program owners and token programs are never the trader.
    if (SWAP_PROGRAMS.has(owner) || TOKEN_PROGRAMS.has(owner)) {
      excluded = true;
      exclusionReason = 'PROGRAM_OR_POOL_OWNER';
    }

    // Direction coherence (the core "not Math.abs" fix).
    let directionOk = false;
    if (legs.direction === 'BUY') {
      directionOk = tokenDelta > 0 && (legs.quoteAddress ? quoteDelta < 0 : true);
    } else if (legs.direction === 'SELL') {
      directionOk = tokenDelta < 0 && (legs.quoteAddress ? quoteDelta > 0 : true);
    } else {
      directionOk = tokenDelta > 0; // unknown direction: receiver of the token
    }
    if (!directionOk) {
      excluded = true;
      if (!exclusionReason) exclusionReason = 'DIRECTION_INCOHERENT';
    }

    const tokenMatchScore = expectedToken > 0
      ? Math.max(0, 1 - relError(Math.abs(tokenDelta), expectedToken) / cfg.amountTolerance)
      : 0;
    let quoteMatchScore = 0;
    if (legs.quoteAddress && legs.hasQuoteLeg && legs.quoteAmount > 0) {
      quoteMatchScore = Math.max(0, 1 - relError(Math.abs(quoteDelta), legs.quoteAmount) / cfg.amountTolerance);
    }

    const isSigner = signerSet.has(owner);
    const isFeePayer = owner === feePayer;

    let score = 0;
    if (directionOk) score += CANDIDATE_WEIGHTS.direction;
    score += CANDIDATE_WEIGHTS.tokenDelta * tokenMatchScore;
    if (legs.quoteAddress && legs.hasQuoteLeg) score += CANDIDATE_WEIGHTS.quoteDelta * quoteMatchScore;
    if (!excluded) score += CANDIDATE_WEIGHTS.notExcluded;
    if (isSigner || isFeePayer) score += CANDIDATE_WEIGHTS.signer;

    reasons.push(
      `tokenDelta=${tokenDelta}`,
      `quoteDelta=${quoteDelta}`,
      `direction=${legs.direction}`,
      `signer=${isSigner}`,
      `feePayer=${isFeePayer}`,
    );

    all.push({ wallet: owner, tokenDelta, quoteDelta, direction: legs.direction, excluded, exclusionReason, isSigner, isFeePayer, score, reasons });
  }

  const viable = all.filter((c) => !c.excluded).sort((a, b) => b.score - a.score);

  let ambiguous = false;
  if (viable.length >= 2 && viable[0].score - viable[1].score < cfg.candidateMargin) {
    ambiguous = true;
  }

  return { candidates: viable, allCandidates: all, ambiguous };
}

// ─── Evidence accumulation ───────────────────────────────────────────────────

function computeAggregate(c: CandidateAccumulator): number {
  if (c.evidences.length === 0) return 0;
  const sum = c.evidences.reduce((s, e) => s + Math.min(1, Math.max(0, e.matchScore * e.walletScore)), 0);
  return sum / c.evidences.length;
}

export function accumulateEvidence(
  existing: CandidateAccumulator[],
  bestWallet: string,
  eventId: string,
  evidence: EvidenceVector,
): AccumulationSummary {
  const now = Date.now();
  const idx = existing.findIndex((c) => c.wallet === bestWallet);

  if (idx >= 0) {
    const c = existing[idx];
    if (!c.matchedTradeEvents.includes(eventId)) c.matchedTradeEvents.push(eventId);
    c.evidences.push(evidence);
    c.lastMatchAt = now;
    c.aggregateConfidence = computeAggregate(c);
    existing[idx] = c;
  } else {
    existing.push({
      wallet: bestWallet,
      matchedTradeEvents: [eventId],
      evidences: [evidence],
      aggregateConfidence: Math.min(1, Math.max(0, evidence.matchScore * evidence.walletScore)),
      firstMatchAt: now,
      lastMatchAt: now,
    });
  }

  const best = existing.reduce((a, b) => (b.aggregateConfidence > a.aggregateConfidence ? b : a), existing[0]);
  const distinctSignatures = new Set(best.evidences.map((e) => e.signature)).size;
  const distinctTokens = new Set(best.evidences.map((e) => e.token)).size;

  return {
    candidates: existing,
    bestWallet: best.wallet,
    distinctSignatures,
    distinctTokens,
    aggregateConfidence: best.aggregateConfidence,
  };
}

// ─── State machine (identity level) ─────────────────────────────────────────

export function resolveIdentityStatus(opts: {
  summary: AccumulationSummary;
  groundTruth: GroundTruthInfo | null;
  cfg: AttributionConfig;
}): { status: CorrelationStatus; reason: string } {
  const { summary, groundTruth, cfg } = opts;

  if (groundTruth) {
    if (summary.bestWallet === groundTruth.wallet) {
      return { status: 'VERIFIED', reason: 'GROUND_TRUTH_MATCH' };
    }
    if (groundTruth.previousWallets.includes(summary.bestWallet)) {
      // Historical wallet: legitimate evidence, but not the active wallet.
      return { status: 'CORRELATED', reason: 'HISTORICAL_WALLET_MATCH' };
    }
    return { status: 'CONFLICT', reason: 'GROUND_TRUTH_MISMATCH' };
  }

  // No ground truth → on-chain evidence only. NEVER VERIFIED.
  if (summary.distinctSignatures >= cfg.minEvents && summary.distinctTokens >= cfg.minTokens) {
    if (summary.aggregateConfidence >= cfg.highConfidenceThreshold) {
      return { status: 'CORRELATED_HIGH_CONFIDENCE', reason: 'MULTI_EVENT_HIGH_CONFIDENCE' };
    }
    return { status: 'CORRELATED', reason: 'MULTI_EVENT_INDEPENDENT' };
  }
  if (summary.distinctSignatures >= 1) {
    return { status: 'CANDIDATE', reason: 'SINGLE_EVENT' };
  }
  return { status: 'UNKNOWN', reason: 'NO_EVIDENCE' };
}
