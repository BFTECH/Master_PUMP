import assert from 'assert';
import { StrictBuyDetector } from '../../engines/fomo/StrictBuyDetector';
import { logger } from '../../shared/logger';

/**
 * StrictBuyDetector is where a swap becomes a BUY — or is rejected with a reason.
 * The reject metric (`unk:` in the monitor poll) is only useful if the reasons
 * are real, and the biggest bucket was wrong: a SELL that closes the token
 * account (a full exit) has NO postTokenBalance at all, so the old code — which
 * only iterated postTokenBalances — computed tokenDelta 0, never reached the
 * SELL branch and reported NO_CLEAR_PATTERN. Measured 2026-09-19: 3,907 such
 * rejects, all with a positive solDelta and a swap program invoked.
 */
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const WALLET = 'Wallet11111111111111111111111111111111111111';
const OTHER = 'Otherx111111111111111111111111111111111111111';
const TOKEN = 'TokenMint111111111111111111111111111111111111';
const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

function key(addr: string) {
  return { pubkey: { toBase58: () => addr }, signer: true, writable: true };
}

interface TokenBalance {
  mint: string;
  amount: number;
  owner?: string;
}

function balance(t: TokenBalance) {
  return {
    mint: t.mint,
    owner: t.owner ?? WALLET,
    uiTokenAmount: { uiAmount: t.amount, uiAmountString: String(t.amount) },
  };
}

/** Minimal ParsedTransactionWithMeta shaped object (wallet is index 0, fee payer). */
function mkTx(opts: {
  solDelta: number; // wallet lamport change (+ received, - spent)
  preTokens?: TokenBalance[];
  postTokens?: TokenBalance[];
  programs?: string[];
  err?: any;
  fee?: number;
}): any {
  const START = 1_000_000_000;
  return {
    meta: {
      err: opts.err ?? null,
      fee: opts.fee ?? 5000,
      preBalances: [START, 0],
      postBalances: [START + opts.solDelta, 0],
      preTokenBalances: (opts.preTokens || []).map(balance),
      postTokenBalances: (opts.postTokens || []).map(balance),
      innerInstructions: [],
    },
    transaction: {
      signatures: ['testSignature1111111111111111111111111111'],
      message: {
        accountKeys: [key(WALLET), key(OTHER)],
        instructions: (opts.programs || [PUMP]).map((p) => ({ programId: { toString: () => p } })),
      },
    },
  };
}

async function runTests() {
  console.log('🧪 Starting StrictBuyDetector Unit Tests...');

  // ── Test 1 - A real buy: SOL spent + token received + swap program ────
  let r = StrictBuyDetector.detect(
    mkTx({ solDelta: -100_000_000, postTokens: [{ mint: TOKEN, amount: 1000 }] }),
    WALLET
  );
  assert.strictEqual(r.isBuy, true, 'Test 1: SOL spent + token received is a BUY');
  assert.strictEqual(r.txType, 'SWAP_BUY', 'Test 1: classified SWAP_BUY');
  assert.strictEqual(r.confidence, 'HIGH', 'Test 1: a known swap program → HIGH');
  console.log('✅ Test 1 - SOL spent + token received → SWAP_BUY');

  // ── Test 2 - FULL-EXIT SELL (token account closed) ────────────────────
  // THE regression: the mint exists only in preTokenBalances. The old code
  // reported tokenDelta 0 and NO_CLEAR_PATTERN instead of SWAP_SELL.
  r = StrictBuyDetector.detect(
    mkTx({ solDelta: 200_000_000, preTokens: [{ mint: TOKEN, amount: 1000 }] }),
    WALLET
  );
  assert.strictEqual(r.isBuy, false, 'Test 2: a sell is not a buy');
  assert.strictEqual(r.txType, 'SWAP_SELL', 'Test 2: SOL received + token account closed → SWAP_SELL');
  assert.ok(r.tokenDelta < 0, 'Test 2: tokenDelta is negative');
  console.log('✅ Test 2 - SOL received + token account CLOSED → SWAP_SELL (was NO_CLEAR_PATTERN)');

  // ── Test 3 - Partial sell (lower post amount) ─────────────────────────
  r = StrictBuyDetector.detect(
    mkTx({
      solDelta: 80_000_000,
      preTokens: [{ mint: TOKEN, amount: 1000 }],
      postTokens: [{ mint: TOKEN, amount: 400 }],
    }),
    WALLET
  );
  assert.strictEqual(r.txType, 'SWAP_SELL', 'Test 3: partial sell → SWAP_SELL');
  assert.strictEqual(r.tokenDelta, -600, 'Test 3: delta is post - pre');
  console.log('✅ Test 3 - Partial sell → SWAP_SELL');

  // ── Test 4 - Rebuy (wallet already held it) is still ignored ──────────
  r = StrictBuyDetector.detect(
    mkTx({
      solDelta: -50_000_000,
      preTokens: [{ mint: TOKEN, amount: 1000 }],
      postTokens: [{ mint: TOKEN, amount: 1500 }],
    }),
    WALLET
  );
  assert.strictEqual(r.isBuy, false, 'Test 4: a rebuy is not a signal');
  assert.strictEqual(r.reason, 'REBUY_IGNORED_NOT_FIRST_ACQUISITION', 'Test 4: rebuy reason preserved');
  console.log('✅ Test 4 - Rebuy (already held) is still ignored');

  // ── Test 5 - Pure token transfer out is NOT a sell ────────────────────
  // No SOL received, so a token leaving the wallet is a transfer, not a sale.
  r = StrictBuyDetector.detect(
    mkTx({
      solDelta: 0,
      preTokens: [{ mint: TOKEN, amount: 1000 }],
      programs: [SPL_TOKEN],
    }),
    WALLET
  );
  assert.notStrictEqual(r.txType, 'SWAP_SELL', 'Test 5: no SOL received → not a sell');
  assert.strictEqual(r.txType, 'TRANSFER', 'Test 5: token leaving with no SOL = TRANSFER');
  console.log('✅ Test 5 - Token transfer out (no SOL) → TRANSFER, not SELL');

  // ── Test 6 - A failed transaction is rejected before analysis ─────────
  r = StrictBuyDetector.detect(
    mkTx({ solDelta: -100_000_000, postTokens: [{ mint: TOKEN, amount: 1000 }], err: { InstructionError: [0, 'Custom'] } }),
    WALLET
  );
  assert.strictEqual(r.reason, 'TX_FAILED', 'Test 6: a failed tx is TX_FAILED');
  assert.strictEqual(r.isBuy, false, 'Test 6: failed tx is never a buy');
  console.log('✅ Test 6 - Failed transaction → TX_FAILED');

  console.log('\n🎉 ALL StrictBuyDetector TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
