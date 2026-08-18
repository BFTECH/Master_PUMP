/**
 * attributionCore.test.ts — Unit tests for the pure V2 attribution core.
 *
 * Covers the mandatory test cases from the implementation spec:
 * two-leg match, inverted direction, single-leg, similar-swap ambiguity,
 * pool exclusion, router/MEV handling, independence, and the identity
 * state machine (VERIFIED / CONFLICT / historical / never-VERIFIED).
 *
 * Run: npx ts-node src/tests/fomo/attributionCore.test.ts
 */

import assert from 'assert';
import {
  SOL_MINT,
  USDC_MINT,
  USDT_MINT,
  analyzeLegs,
  attributeWallets,
  accumulateEvidence,
  resolveIdentityStatus,
  matchTrade,
  AttributionConfig,
  CandidateAccumulator,
  TradeCandidate,
} from '../../engines/fomo/attributionCore';

const RAYDIUM = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8';
const TOKEN = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2rC'; // arbitrary token mint
const TRADER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const BOT = 'FtxGGdvbG9kM9jF3Vb3u6KV7J3XpK7sL9y4p5q6r7s8t';

const cfg: AttributionConfig = {
  poolCandidates: 4,
  timeWindowMs: 90_000,
  amountTolerance: 0.05,
  minMatchScore: 0.60,
  matchMargin: 0.05,
  minCandidateScore: 0.50,
  candidateMargin: 0.05,
  minEvents: 3,
  minTokens: 2,
  highConfidenceThreshold: 0.80,
};

function trade(over: Partial<TradeCandidate>): TradeCandidate {
  return {
    txHash: 'sig1',
    pool: 'pool1',
    fromToken: SOL_MINT,
    toToken: TOKEN,
    fromAmount: 1.0,
    toAmount: 100,
    blockTimestamp: 1_000_000,
    ...over,
  };
}

function makeTx(over: any = {}): any {
  return {
    transaction: {
      message: {
        accountKeys: over.accountKeys || [
          { pubkey: BOT, signer: true, writable: true },   // index 0 = fee payer (bot)
          { pubkey: TRADER, signer: false, writable: false }, // trader (MEV: bot pays)
          { pubkey: RAYDIUM, signer: false, writable: true }, // pool owner (program)
        ],
      },
    },
    meta: {
      err: null,
      preBalances: over.preBalances || [10_000_000_000, 10_000_000_000, 100_000_000_000],
      postBalances: over.postBalances || [9_990_000_000, 9_000_000_000, 101_000_000_000],
      preTokenBalances: over.preTokenBalances || [
        { mint: TOKEN, owner: TRADER, uiTokenAmount: { uiAmount: 0 } },
        { mint: TOKEN, owner: RAYDIUM, uiTokenAmount: { uiAmount: 1_000_000 } },
      ],
      postTokenBalances: over.postTokenBalances || [
        { mint: TOKEN, owner: TRADER, uiTokenAmount: { uiAmount: 100 } },
        { mint: TOKEN, owner: RAYDIUM, uiTokenAmount: { uiAmount: 999_900 } },
      ],
    },
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  ✅ ${name}`);
}

console.log('🧪 attributionCore V2 unit tests\n');

// ── analyzeLegs ─────────────────────────────────────────────────────────────
test('BUY legs (quote→token)', () => {
  const l = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  assert.strictEqual(l.direction, 'BUY');
  assert.strictEqual(l.tokenAddress, TOKEN);
  assert.strictEqual(l.quoteAddress, SOL_MINT);
  assert.strictEqual(l.quoteSymbol, 'SOL');
});

test('BUY legs with USDC (USDC→token)', () => {
  const l = analyzeLegs({ inTokenAddress: USDC_MINT, outTokenAddress: TOKEN, inHumanAmount: 500.0, outHumanAmount: 100 });
  assert.strictEqual(l.direction, 'BUY');
  assert.strictEqual(l.tokenAddress, TOKEN);
  assert.strictEqual(l.quoteAddress, USDC_MINT);
  assert.strictEqual(l.quoteSymbol, 'USDC');
  assert.strictEqual(l.quoteAmount, 500.0);
});

test('SELL legs (token→quote)', () => {
  const l = analyzeLegs({ inTokenAddress: TOKEN, outTokenAddress: SOL_MINT, inHumanAmount: 100, outHumanAmount: 1.0 });
  assert.strictEqual(l.direction, 'SELL');
});

test('both quotes → invalid', () => {
  const l = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', inHumanAmount: 1, outHumanAmount: 170 });
  assert.strictEqual(l.valid, false);
  assert.strictEqual(l.bothQuotes, true);
});

// ── matchTrade ──────────────────────────────────────────────────────────────
test('Test 1: two-leg correct match', () => {
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  const r = matchTrade(legs, [trade({ txHash: 'sig1' })], 1_000_000, cfg);
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.txHash, 'sig1');
  assert.strictEqual(r.degraded, false);
});

test('Test 2: inverted direction rejected', () => {
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  // trade is a SELL (token→SOL) while event is BUY
  const r = matchTrade(legs, [trade({ fromToken: TOKEN, toToken: SOL_MINT, fromAmount: 100, toAmount: 1.0 })], 1_000_000, cfg);
  assert.strictEqual(r.matched, false);
});

test('Test 3: single-leg degraded match (lower score)', () => {
  // quote amount missing (inHumanAmount=0) → only output leg available
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 0, outHumanAmount: 100 });
  const r = matchTrade(legs, [trade({ txHash: 'sig1', fromAmount: 0, toAmount: 100 })], 1_000_000, cfg);
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.degraded, true);
});

test('Test 4: two similar swaps → ambiguous', () => {
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  const r = matchTrade(legs, [
    trade({ txHash: 'sigA' }),
    trade({ txHash: 'sigB' }),
  ], 1_000_000, cfg);
  assert.strictEqual(r.matched, false);
  assert.strictEqual(r.ambiguous, true);
});

test('Test 5: wrong token (pool mismatch) → no match', () => {
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  const r = matchTrade(legs, [trade({ toToken: 'OTHERTOKEN', fromToken: SOL_MINT })], 1_000_000, cfg);
  assert.strictEqual(r.matched, false);
});

// ── attributeWallets ────────────────────────────────────────────────────────
test('Test 6: pool with matching |delta| excluded; trader selected', () => {
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  const { candidates, ambiguous } = attributeWallets(makeTx(), legs, cfg);
  assert.strictEqual(ambiguous, false);
  assert.strictEqual(candidates[0].wallet, TRADER);
  // the pool (RAYDIUM) must be excluded
  assert.ok(!candidates.some((c) => c.wallet === RAYDIUM));
});

test('Test 7: router pays gas but is not trader', () => {
  // fee payer (BOT) has no token balance entry → not even a candidate
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  const { candidates } = attributeWallets(makeTx(), legs, cfg);
  assert.ok(!candidates.some((c) => c.wallet === BOT));
});

test('Test 8: MEV trader with different feePayer identified from balances', () => {
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  const { candidates } = attributeWallets(makeTx(), legs, cfg);
  // TRADER is not the fee payer (BOT is), yet still identified
  assert.strictEqual(candidates[0].wallet, TRADER);
});

test('first-owner is not blindly returned (sorted by score)', () => {
  // Add a second viable candidate with a smaller token delta so TRADER must win by score.
  const legs = analyzeLegs({ inTokenAddress: SOL_MINT, outTokenAddress: TOKEN, inHumanAmount: 1.0, outHumanAmount: 100 });
  const second = 'CsiW6g3t8Q7zJcXn5p3jLm8bY1rA4dK9fG2hE5uT0nM';
  const pre = [
    { mint: TOKEN, owner: TRADER, uiTokenAmount: { uiAmount: 0 } },
    { mint: TOKEN, owner: RAYDIUM, uiTokenAmount: { uiAmount: 1_000_000 } },
    { mint: TOKEN, owner: second, uiTokenAmount: { uiAmount: 0 } },
  ];
  const post = [
    { mint: TOKEN, owner: TRADER, uiTokenAmount: { uiAmount: 100 } },
    { mint: TOKEN, owner: RAYDIUM, uiTokenAmount: { uiAmount: 999_900 } },
    { mint: TOKEN, owner: second, uiTokenAmount: { uiAmount: 5 } },
  ];
  const { candidates } = attributeWallets(makeTx({ preTokenBalances: pre, postTokenBalances: post }), legs, cfg);
  assert.strictEqual(candidates[0].wallet, TRADER);
});

// ── Evidence accumulation + state machine ───────────────────────────────────
function buildSummary(evs: { sig: string; token: string }[], best: string): any {
  let acc: CandidateAccumulator[] = [];
  let summary: any = null;
  for (const e of evs) {
    summary = accumulateEvidence(acc, best, `evt-${e.sig}`, {
      signature: e.sig,
      token: e.token,
      timestamp: 1_000_000,
      matchScore: 0.7,
      walletScore: 0.7,
    });
    acc = summary.candidates;
  }
  return summary;
}

test('Test 10: 3 distinct signatures + 2 tokens → CORRELATED (never VERIFIED)', () => {
  const summary = buildSummary(
    [
      { sig: 's1', token: TOKEN },
      { sig: 's2', token: TOKEN },
      { sig: 's3', token: 'ANOTHERTOKEN' },
    ],
    TRADER,
  );
  const r = resolveIdentityStatus({ summary, groundTruth: null, cfg });
  assert.strictEqual(r.status, 'CORRELATED');
  assert.notStrictEqual(r.status, 'VERIFIED');
});

test('Test 11: repeated single signature → CANDIDATE (not correlated)', () => {
  const summary = buildSummary(
    [
      { sig: 's1', token: TOKEN },
      { sig: 's1', token: TOKEN },
      { sig: 's1', token: TOKEN },
    ],
    TRADER,
  );
  const r = resolveIdentityStatus({ summary, groundTruth: null, cfg });
  assert.strictEqual(r.status, 'CANDIDATE');
});

test('Test 12: ground truth match → VERIFIED', () => {
  const summary = buildSummary([{ sig: 's1', token: TOKEN }], TRADER);
  const r = resolveIdentityStatus({ summary, groundTruth: { wallet: TRADER, previousWallets: [] }, cfg });
  assert.strictEqual(r.status, 'VERIFIED');
});

test('Test 13: ground truth mismatch → CONFLICT', () => {
  const summary = buildSummary([{ sig: 's1', token: TOKEN }], TRADER);
  const r = resolveIdentityStatus({ summary, groundTruth: { wallet: 'OTHERWALLET', previousWallets: [] }, cfg });
  assert.strictEqual(r.status, 'CONFLICT');
});

test('Test 14: wallet in previousWallets → historical match (CORRELATED, not CONFLICT)', () => {
  const summary = buildSummary([{ sig: 's1', token: TOKEN }], TRADER);
  const r = resolveIdentityStatus({ summary, groundTruth: { wallet: 'NEWWALLET', previousWallets: [TRADER] }, cfg });
  assert.strictEqual(r.status, 'CORRELATED');
  assert.notStrictEqual(r.status, 'CONFLICT');
});

test('Test 15: no ground truth, single event → CANDIDATE (never VERIFIED)', () => {
  const summary = buildSummary([{ sig: 's1', token: TOKEN }], TRADER);
  const r = resolveIdentityStatus({ summary, groundTruth: null, cfg });
  assert.strictEqual(r.status, 'CANDIDATE');
  assert.notStrictEqual(r.status, 'VERIFIED');
});

console.log(`\n✅ All ${passed} attributionCore tests passed!`);
