import assert from 'assert';
import { fomoFeedSignalSource } from '../../engines/fomo/FomoFeedSignalSource';
import { logger } from '../../shared/logger';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

// ─── Mints ──────────────────────────────────────────────────────────────────
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN_A = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'; // WIF
const TOKEN_B = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'; // arbitrary token
const SOLANA = 1399811149; // Solana network id (see fomo_js/chains-9f2hf8KG.js)

const IDENTITY_WALLET = '43nktK56Bfk3yJK9iqr3Kzyt9npgEB6sPYKAeoYMxeug';

async function runTests() {
  console.log('🧪 Starting FomoFeedSignalSource Unit Tests...');

  // Seed the private identity map directly (no DB required — processEvent only
  // reads this map; the FomoIdentity lookup lives in refreshIdentities()).
  (fomoFeedSignalSource as any).identityByHandle = new Map([
    ['dumbcrayoneater', { wallet: IDENTITY_WALLET, tiers: ['VERIFIED'], verified: true }],
  ]);

  // Collect emitted 'buy' events.
  const emitted: any[] = [];
  const onBuy = (e: any) => emitted.push(e);
  fomoFeedSignalSource.on('buy', onBuy);

  const processEvent = (ev: any) => (fomoFeedSignalSource as any).processEvent(ev);

  try {
    // ── Test 1: BUY (SOL → token) emits a well-formed signal ──────────────
    emitted.length = 0;
    const ok = await processEvent({
      fomoId: 'buy-1',
      fomoHandle: '@dumbcrayoneater',
      inTokenAddress: SOL, inHumanAmount: 2.5,
      outTokenAddress: TOKEN_A, outHumanAmount: 1000,
      inNetworkId: SOLANA, outNetworkId: SOLANA,
      provider: 'DFLOW', createdAt: new Date(),
    });
    assert.strictEqual(ok, true, 'BUY must emit');
    assert.strictEqual(emitted.length, 1, 'exactly one buy event');
    const e = emitted[0];
    assert.strictEqual(e.wallet, IDENTITY_WALLET, 'wallet = identity wallet');
    assert.strictEqual(e.handle, '@dumbcrayoneater', 'handle preserved');
    assert.strictEqual(e.tokenMint, TOKEN_A, 'tokenMint = token leg');
    assert.strictEqual(e.baseAmount, 2.5, 'baseAmount = quote spent (SOL)');
    assert.strictEqual(e.tokenAmount, 1000, 'tokenAmount = token received');
    assert.strictEqual(e.signature, 'feed:buy-1', 'synthetic signature');
    assert.strictEqual(e.source, 'fomo_feed_signal', 'source tag');
    console.log('✅ Test 1 - BUY (SOL→token) emits correctly');

    // ── Test 2: SELL (token → SOL) is ignored ─────────────────────────────
    emitted.length = 0;
    const sell = await processEvent({
      fomoId: 'sell-1', fomoHandle: '@dumbcrayoneater',
      inTokenAddress: TOKEN_A, inHumanAmount: 1000,
      outTokenAddress: SOL, outHumanAmount: 2.5,
      inNetworkId: SOLANA, outNetworkId: SOLANA,
      provider: 'DFLOW', createdAt: new Date(),
    });
    assert.strictEqual(sell, false, 'SELL must NOT emit');
    assert.strictEqual(emitted.length, 0, 'no event for SELL');
    console.log('✅ Test 2 - SELL (token→SOL) ignored');

    // ── Test 3: token ↔ token (no quote leg) is ignored ───────────────────
    emitted.length = 0;
    const tokentoken = await processEvent({
      fomoId: 'tt-1', fomoHandle: '@dumbcrayoneater',
      inTokenAddress: TOKEN_A, inHumanAmount: 100,
      outTokenAddress: TOKEN_B, outHumanAmount: 200,
      inNetworkId: SOLANA, outNetworkId: SOLANA,
      provider: 'DFLOW', createdAt: new Date(),
    });
    assert.strictEqual(tokentoken, false, 'token↔token must NOT emit');
    assert.strictEqual(emitted.length, 0, 'no event for token↔token');
    console.log('✅ Test 3 - token↔token ignored');

    // ── Test 4: quote ↔ quote (SOL↔USDC) is ignored ───────────────────────
    emitted.length = 0;
    const bothQuotes = await processEvent({
      fomoId: 'q-1', fomoHandle: '@dumbcrayoneater',
      inTokenAddress: SOL, inHumanAmount: 2.5,
      outTokenAddress: USDC, outHumanAmount: 500,
      inNetworkId: SOLANA, outNetworkId: SOLANA,
      provider: 'DFLOW', createdAt: new Date(),
    });
    assert.strictEqual(bothQuotes, false, 'SOL↔USDC must NOT emit');
    assert.strictEqual(emitted.length, 0, 'no event for quote↔quote');
    console.log('✅ Test 4 - quote↔quote (SOL↔USDC) ignored');

    // ── Test 5: unknown handle is ignored ─────────────────────────────────
    emitted.length = 0;
    const unknown = await processEvent({
      fomoId: 'unk-1', fomoHandle: '@notinthelist',
      inTokenAddress: SOL, inHumanAmount: 2.5,
      outTokenAddress: TOKEN_A, outHumanAmount: 1000,
      inNetworkId: SOLANA, outNetworkId: SOLANA,
      provider: 'DFLOW', createdAt: new Date(),
    });
    assert.strictEqual(unknown, false, 'unknown handle must NOT emit');
    assert.strictEqual(emitted.length, 0, 'no event for unknown handle');
    console.log('✅ Test 5 - unknown handle ignored');

    // ── Test 6: USDC-quoted BUY emits; handle normalization (no @) ───────
    emitted.length = 0;
    const usdcBuy = await processEvent({
      fomoId: 'buy-2', fomoHandle: 'dumbcrayoneater', // no @ prefix
      inTokenAddress: USDC, inHumanAmount: 500,
      outTokenAddress: TOKEN_B, outHumanAmount: 3000,
      inNetworkId: SOLANA, outNetworkId: SOLANA,
      provider: 'DFLOW', createdAt: new Date(),
    });
    assert.strictEqual(usdcBuy, true, 'USDC→token BUY must emit');
    assert.strictEqual(emitted.length, 1, 'exactly one buy event');
    assert.strictEqual(emitted[0].tokenMint, TOKEN_B, 'tokenMint correct for USDC quote');
    assert.strictEqual(emitted[0].baseAmount, 500, 'baseAmount = USDC quote spent');
    assert.strictEqual(emitted[0].handle, 'dumbcrayoneater', 'handle without @ preserved');
    console.log('✅ Test 6 - USDC→token BUY emits (handle without @ prefix)');

    // ── Test 7: cross-chain (Solana USDC → Robinhood token) is ignored ─────
    emitted.length = 0;
    const cross = await processEvent({
      fomoId: 'cross-1', fomoHandle: '@dumbcrayoneater',
      inTokenAddress: USDC, inHumanAmount: 500,
      outTokenAddress: '0xbc9e7b1c5c0081f4ae85e71ec95703d3dec9ffad', outHumanAmount: 3000,
      inNetworkId: SOLANA, outNetworkId: 4663, // Robinhood chain
      provider: 'RELAY', createdAt: new Date(),
    });
    assert.strictEqual(cross, false, 'cross-chain must NOT emit');
    assert.strictEqual(emitted.length, 0, 'no event for cross-chain swap');
    console.log('✅ Test 7 - cross-chain swap ignored (Solana-only network filter)');

    console.log('\n🎉 ALL FomoFeedSignalSource TESTS PASSED!');
  } finally {
    fomoFeedSignalSource.removeListener('buy', onBuy);
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
