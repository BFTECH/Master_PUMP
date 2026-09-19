import assert from 'assert';
import { ConvergenceDetector } from '../../engines/smartMoney/ConvergenceDetector';
import {
  FomoFirstBuyFilter,
  FirstBuyStore,
  FirstBuyRecordInput,
} from '../../engines/fomo/FomoFirstBuyFilter';
import { signalSourceGate } from '../../engines/fomo/SignalSourceGate';
import { signalSourceModeService } from '../../engines/fomo/SignalSourceModeService';
import { fomoAlertService } from '../../engines/fomo/FomoAlertService';
import { FomoConvergenceState } from '../../models/FomoConvergenceState';
import { CacheManager } from '../../shared/cache';
import { logger } from '../../shared/logger';
import { FomoBuyEvent } from '../../engines/fomo/types';
import { FomoTier } from '../../models/FomoIdentity';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const TOKEN_X = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const TOKEN_Y = '8yLYuh3DX98e08YKTSEqcE6kClifUrB94SUaKpKtBvTv';
const TOKEN_Z = '9zMZvi4EY09f19ZLUTFEfF7lMmjgVsC05VTbLqLwCwUw';

class InMemoryFirstBuyStore implements FirstBuyStore {
  private keys = new Set<string>();
  async insert(rec: FirstBuyRecordInput): Promise<boolean> {
    if (this.keys.has(rec.key)) return false;
    this.keys.add(rec.key);
    return true;
  }
}

// Minimal mocking utility (same pattern as other FOMO tests)
const stubs: any[] = [];
function stubObj(obj: any, method: string, fakeFn: any) {
  const original = obj[method];
  obj[method] = fakeFn;
  stubs.push({ obj, method, original });
}
function restoreStubs() {
  while (stubs.length > 0) {
    const s = stubs.pop();
    s.obj[s.method] = s.original;
  }
}

function mkEvent(handle: string, opts: { smart?: string; mint?: string; sig?: string; marketCap?: number; baseAmount?: number; qualityScore?: number } = {}): FomoBuyEvent {
  return {
    wallet: `W_${handle}`,
    handle,
    signature: opts.sig || `sig_${handle}_${Math.random()}`,
    slot: 0,
    timestamp: new Date(),
    tokenMint: opts.mint || TOKEN_X,
    tokenSymbol: 'TOKEN',
    marketCap: opts.marketCap ?? 25000,
    baseAmount: opts.baseAmount ?? 1,
    tokenAmount: 100,
    tiers: ['VERIFIED'] as FomoTier[],
    confidence: 'MEDIUM',
    smartWalletReputation: opts.smart,
    fomoVerified: true,
    qualityScore: opts.qualityScore ?? (opts.smart === 'ELITE' ? 98 : opts.smart === 'TRUSTED' ? 85 : 50),
    source: 'fomo_feed_signal',
  };
}

async function runTests() {
  console.log('🧪 Starting FomoSignalClassification Tests...');

  const buffer = (ConvergenceDetector as any).buffer as Map<string, any>;
  const persistTimers = (ConvergenceDetector as any).persistTimers as Map<string, NodeJS.Timeout>;
  const reset = () => {
    for (const t of persistTimers.values()) clearTimeout(t);
    persistTimers.clear();
    buffer.clear();
  };

  // Captured intelligence from the last sendOrUpdateCanonicalAlert call.
  let lastIntelligence: any = null;

  try {
    // ── Global stubs (no DB / RPC / Telegram in unit tests) ────────────────
    stubObj(signalSourceGate, 'evaluate', async (wallet: string) => ({
      accepted: true,
      source: 'FOMO',
      wallet,
      handle: String(wallet).replace(/^W_/, ''),
    }));
    stubObj(signalSourceModeService, 'getTopTraders', async () => [] as string[]);
    stubObj(signalSourceModeService, 'getBlacklist', async () => [] as string[]);
    // Replicate PRODUCTION behavior: the real service sets item.messageId
    // internally before returning it. Capture the intelligence payload.
    stubObj(fomoAlertService, 'sendOrUpdateCanonicalAlert', async (item: any, _st: any, _ev: any, intelligence: any) => {
      lastIntelligence = intelligence;
      item.messageId = 12345;
      return 12345;
    });
    stubObj(FomoConvergenceState, 'updateOne', async () => ({ ok: 1 } as any));

    // Fresh first-buy filter per scenario so traders are "first buyers" again.
    const freshFilter = () => {
      ConvergenceDetector.firstBuyFilter = new FomoFirstBuyFilter(new InMemoryFirstBuyStore());
    };
    ConvergenceDetector.tokenInfoFetcher = async () => ({
      marketCap: 25000,
      symbol: 'TOKEN',
      liquidityUsd: 12345,
      volume24h: 67890,
      holders: 123,
      source: 'pump.fun',
    });

    // ── Test 1: single FOMO buyer, no smart money → class FOMO ─────────────
    reset(); freshFilter();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice'));
    assert.strictEqual(lastIntelligence.signalClass, 'FOMO', 'single non-SM buyer → FOMO');
    assert.strictEqual(lastIntelligence.smartMoneyWallets, 0, 'no smart money wallets');
    console.log('✅ Test 1 - single FOMO buyer → class FOMO');

    reset(); freshFilter();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 100000, source: 'dexscreener' });
    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', { smart: 'ELITE', marketCap: 100000 }));
    assert.strictEqual(lastIntelligence.signalClass, 'SMART_MONEY', 'single ELITE buyer on >$55K token → SMART_MONEY');
    assert.strictEqual(lastIntelligence.smartMoneyWallets, 1, '1 smart money wallet');
    console.log('✅ Test 2 - single ELITE buyer → class SMART_MONEY');

    // ── Test 3: 3 buyers, none smart → class CONVERGENCE ───────────────────
    reset(); freshFilter();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', { sig: 'a1' }));
    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', { sig: 'b1' }));
    await ConvergenceDetector.registerFomoBuy(mkEvent('charlie', { sig: 'c1' }));
    assert.strictEqual(lastIntelligence.signalClass, 'CONVERGENCE', '3 buyers no SM → CONVERGENCE');
    assert.strictEqual(lastIntelligence.smartMoneyWallets, 0, '0 smart money');
    assert.strictEqual(lastIntelligence.fomoVerifiedWallets, 3, '3 verified wallets');
    console.log('✅ Test 3 - 3 buyers no SM → class CONVERGENCE');

    // ── Test 4: 3 buyers, 2 smart on >$55K token → class FOMO_SMART_MONEY ──
    reset(); freshFilter();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 100000, source: 'dexscreener' });
    await ConvergenceDetector.registerFomoBuy(mkEvent('alice', { smart: 'ELITE', sig: 'a1', marketCap: 100000 }));
    await ConvergenceDetector.registerFomoBuy(mkEvent('bob', { smart: 'TRUSTED', sig: 'b1', marketCap: 100000 }));
    await ConvergenceDetector.registerFomoBuy(mkEvent('charlie', { sig: 'c1', marketCap: 100000 }));
    assert.strictEqual(lastIntelligence.signalClass, 'FOMO_SMART_MONEY', '3 buyers + 2 SM on >$55K token → FOMO_SMART_MONEY');
    assert.strictEqual(lastIntelligence.smartMoneyWallets, 2, '2 smart money wallets');
    console.log('✅ Test 4 - 3 buyers, 2 SM → class FOMO_SMART_MONEY');

    // ── Test 5: token enrichment failure degrades gracefully ───────────────
    reset(); freshFilter();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    ConvergenceDetector.tokenInfoFetcher = async () => { throw new Error('DexScreener down'); };
    await ConvergenceDetector.registerFomoBuy(mkEvent('dave'));
    const itemE = buffer.get(TOKEN_X);
    assert.ok(itemE, 'buffer item must exist');
    assert.strictEqual(itemE.tokenIntelligence.source, 'unknown', 'tokenIntelligence degrades to unknown');
    assert.strictEqual(itemE.uniqueBuyers.has('W_dave'), true, 'buyer still registered despite enrichment failure');
    assert.strictEqual(lastIntelligence.signalClass, 'FOMO', 'signal still emitted (class FOMO)');
    console.log('✅ Test 5 - token enrichment failure → degrades gracefully (signal emitted)');

    // ── Test 5b: a transient enrichment failure is RETRIED, not cached ────────
    // A single failed fetch used to be cached as `unknown` for the token's whole
    // lifetime, so mcAtTrigger stayed 0 and the UNKNOWN_MC_GATE held every
    // convergence of that token (107 holds on 2026-09-19).
    reset(); freshFilter();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    let enrichCalls = 0;
    ConvergenceDetector.tokenInfoFetcher = async () => {
      enrichCalls++;
      if (enrichCalls === 1) throw new Error('pump.fun 429');
      return { marketCap: 42000, symbol: 'RETRY', source: 'pump.fun' };
    };
    await ConvergenceDetector.registerFomoBuy(mkEvent('retry1'));
    const itemR = buffer.get(TOKEN_X);
    assert.strictEqual(itemR.tokenIntelligence.source, 'unknown', 'Test 5b: failing call degrades to unknown');
    assert.strictEqual(enrichCalls, 1, 'Test 5b: exactly one call — the cooldown blocks a burst');
    // Simulate the cooldown elapsing, then a later buyer arrives.
    itemR.lastEnrichAt = Date.now() - 120_000;
    await ConvergenceDetector.registerFomoBuy(mkEvent('retry2'));
    assert.strictEqual(enrichCalls, 2, 'Test 5b: the failed enrichment is retried after the cooldown');
    assert.strictEqual(itemR.tokenIntelligence.marketCap, 42000, 'Test 5b: a real MC replaces the cached unknown');
    // The symbol is deliberately NOT overwritten when the item already has one
    // (`if (info.symbol && !item.tokenSymbol)`) — it stays whatever the event set.
    assert.strictEqual(itemR.tokenSymbol, 'TOKEN', 'Test 5b: an existing symbol is preserved');
    console.log('✅ Test 5b - transient enrichment failure is retried (not cached as unknown)');

    // ── Test 5c: a known marketCap with an UNKNOWN holder count is re-enriched ─
    // A restored convergence (or one enriched before the holder count joined this
    // path) has a marketCap but no holders. `hasMc` alone would never re-fetch it,
    // so the alert would print "Holders: N/A" for that token's whole lifetime —
    // including every window reset of the same mint, which reuses this item.
    reset(); freshFilter();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    let holderCalls = 0;
    ConvergenceDetector.tokenInfoFetcher = async () => {
      holderCalls++;
      if (holderCalls === 1) return { marketCap: 25000, symbol: 'TOKEN', source: 'pump.fun' };
      return { marketCap: 25000, symbol: 'TOKEN', holders: 348, source: 'pump.fun' };
    };
    await ConvergenceDetector.registerFomoBuy(mkEvent('hold1'));
    const itemH = buffer.get(TOKEN_X);
    assert.strictEqual(itemH.tokenIntelligence.holders, undefined, 'Test 5c: first pass has no holder count');
    assert.strictEqual(holderCalls, 1, 'Test 5c: one enrichment so far');
    // A second buyer in the SAME burst must not re-fetch (cooldown).
    await ConvergenceDetector.registerFomoBuy(mkEvent('hold2'));
    assert.strictEqual(holderCalls, 1, 'Test 5c: the cooldown blocks a burst');
    // After the cooldown only the missing count can trigger the retry — the
    // market cap is already known.
    itemH.lastEnrichAt = Date.now() - 120_000;
    await ConvergenceDetector.registerFomoBuy(mkEvent('hold3'));
    assert.strictEqual(holderCalls, 2, 'Test 5c: a missing holder count re-enriches after the cooldown');
    assert.strictEqual(itemH.tokenIntelligence.holders, 348, 'Test 5c: the count lands on the item');
    console.log('✅ Test 5c - a known marketCap with an unknown holder count is re-enriched');

    // ── Test 6: unique wallets, not events ─────────────────────────────────
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 50000, source: 'dexscreener' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('eve', { sig: 'e1' }));
    await ConvergenceDetector.registerFomoBuy(mkEvent('eve', { sig: 'e2' }));
    await ConvergenceDetector.registerFomoBuy(mkEvent('eve', { sig: 'e3' }));
    const itemF = buffer.get(TOKEN_X);
    assert.strictEqual(itemF.uniqueBuyers.size, 1, '3 events same wallet → 1 unique buyer');
    assert.strictEqual(lastIntelligence.smartMoneyWallets, 0, 'unique-wallet count used, not events');
    // ── Test 7: low MC (<= 55k) + Smart Money / Top Trader → class MOON_TOKEN ────
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 25000, source: 'pump.fun' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('frank', { smart: 'ELITE', marketCap: 25000 }));
    assert.strictEqual(lastIntelligence.signalClass, 'MOON_TOKEN', 'low MC + SM buyer → MOON_TOKEN');
    assert.strictEqual(lastIntelligence.smartMoneyWallets, 1, '1 smart money wallet');
    console.log('✅ Test 7 - low MC (<= 55k) + SM buyer → class MOON_TOKEN');

    // ── Test 7b: low MC (<= 55k) + micro-bet (< 0.2 SOL) → class SMART_MONEY (not MOON) ──
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 25000, source: 'pump.fun' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('frank', { smart: 'ELITE', marketCap: 25000, baseAmount: 0.1 }));
    assert.strictEqual(lastIntelligence.signalClass, 'SMART_MONEY', 'micro-bet from solo SM buyer → SMART_MONEY (fails conviction gate)');
    console.log('✅ Test 7b - micro-bet (< 0.2 SOL) from solo SM buyer → class SMART_MONEY');

    // ── Test 8: MOON per-trader cap demotes the 2nd MOON from the same trader ──
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 25000, source: 'pump.fun' });
    ConvergenceDetector.moonMaxPerTrader = 1;
    ConvergenceDetector.moonCapWindowMs = 3600000; // 1h window
    (ConvergenceDetector as any).moonSignalTracker.clear();
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    CacheManager.analysisLockCache.set(`safety_${TOKEN_Y}`, true);
    CacheManager.analysisLockCache.set(`safety_${TOKEN_Z}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('frank', { smart: 'ELITE', marketCap: 25000, mint: TOKEN_X, sig: 'f1' }));
    assert.strictEqual(lastIntelligence.signalClass, 'MOON_TOKEN', '1st MOON from frank → MOON_TOKEN');
    await ConvergenceDetector.registerFomoBuy(mkEvent('frank', { smart: 'ELITE', marketCap: 25000, mint: TOKEN_Y, sig: 'f2' }));
    assert.strictEqual(lastIntelligence.signalClass, 'SMART_MONEY', '2nd MOON from frank → demoted to SMART_MONEY');
    await ConvergenceDetector.registerFomoBuy(mkEvent('grace', { smart: 'ELITE', marketCap: 25000, mint: TOKEN_Z, sig: 'g1' }));
    assert.strictEqual(lastIntelligence.signalClass, 'MOON_TOKEN', '1st MOON from grace (different trader) → MOON_TOKEN');
    // restore default cap for any later tests
    ConvergenceDetector.moonMaxPerTrader = 3;
    console.log('✅ Test 8 - MOON per-trader cap demotes the 2nd signal from the same trader');

    // ── Test 9: blacklisted trader is fully suppressed (no signal) ──────────
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 25000, source: 'pump.fun' });
    // Override the blacklist stub for this scenario (stubs restore LIFO).
    stubObj(signalSourceModeService, 'getBlacklist', async () => ['mallory']);
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    lastIntelligence = null;
    await ConvergenceDetector.registerFomoBuy(mkEvent('mallory', { smart: 'ELITE', marketCap: 25000 }));
    assert.strictEqual(buffer.get(TOKEN_X), undefined, 'blacklisted trader must not create a buffer item');
    assert.strictEqual(lastIntelligence, null, 'no alert sent for blacklisted trader');
    console.log('✅ Test 9 - blacklisted trader is fully suppressed (no signal)');

    // ── Test 10: 2 Top Traders co-invest → class SUPER_MOON ─────────────────
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 30000, source: 'pump.fun' });
    stubObj(signalSourceModeService, 'getTopTraders', async () => ['jebbas', 'smol_intern']);
    stubObj(signalSourceModeService, 'getBlacklist', async () => [] as string[]);
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('jebbas', { sig: 'j1', marketCap: 30000 }));
    assert.strictEqual((lastIntelligence as any)?.signalClass, 'MOON_TOKEN', '1st Top Trader → MOON_TOKEN');
    await ConvergenceDetector.registerFomoBuy(mkEvent('smol_intern', { sig: 's1', marketCap: 30000 }));
    assert.strictEqual((lastIntelligence as any)?.signalClass, 'SUPER_MOON', '2nd Top Trader arrives → promoted to SUPER_MOON');
    console.log('✅ Test 10 - 2 Top Traders co-invest → class SUPER_MOON');

    // ── Test 11: FOMO ceiling ($45K) and SMART_MONEY ceiling ($200K) gates ──
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 50000, source: 'pump.fun' });
    stubObj(signalSourceModeService, 'getTopTraders', async () => [] as string[]);
    stubObj(signalSourceModeService, 'getBlacklist', async () => [] as string[]);
    CacheManager.analysisLockCache.set(`safety_${TOKEN_X}`, true);
    (lastIntelligence as any) = null;
    // Solo standard buyer on $50K token -> dropped by FOMO ceiling gate (> $45K)
    await ConvergenceDetector.registerFomoBuy(mkEvent('standard_joe', { sig: 'sj1', marketCap: 50000 }));
    assert.strictEqual(lastIntelligence, null, 'solo standard FOMO buy on > $45K token dropped');

    // Solo standard buyer on $25K token -> alerted as FOMO (<= $45K and below graduation zone)
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 25000, source: 'pump.fun' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_Y}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('standard_joe', { sig: 'sj2', mint: TOKEN_Y, marketCap: 25000 }));
    assert.strictEqual((lastIntelligence as any)?.signalClass, 'FOMO', 'solo standard FOMO buy on <= $45K token alerted');

    // Solo Smart Money on $150K token -> alerted as SMART_MONEY (within <= $200K ceiling)
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 150000, source: 'dexscreener' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_Z}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('frank', { smart: 'ELITE', sig: 'sm1', mint: TOKEN_Z, marketCap: 150000 }));
    assert.strictEqual((lastIntelligence as any)?.signalClass, 'SMART_MONEY', 'smart money on <= $200K token passes');

    // Solo Smart Money on $250K token -> dropped by SMART_MONEY ceiling gate (> $200K)
    const TOKEN_W = '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM4';
    (lastIntelligence as any) = null;
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 250000, source: 'dexscreener' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_W}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('frank', { smart: 'ELITE', sig: 'sm2', mint: TOKEN_W, marketCap: 250000 }));
    assert.strictEqual(lastIntelligence, null, 'smart money on > $200K token dropped by ceiling gate');

    console.log('✅ Test 11 - Ceiling gates (FOMO <= $45K, SMART_MONEY <= $200K)');

    // ── Test 12: Anti-Zombie Gate (> 48h) & Liquidity Depth Gate (< 15%) ───
    const TOKEN_ZOMBIE = '7pQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofZB';
    const TOKEN_LOW_LIQ = '9pQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofLQ';

    // Solo SMART_MONEY on 72h old token -> dropped by Anti-Zombie gate
    (lastIntelligence as any) = null;
    ConvergenceDetector.tokenInfoFetcher = async () => ({
      marketCap: 100000,
      liquidityUsd: 30000,
      ageMs: 72 * 3600 * 1000, // 72 hours old
      source: 'dexscreener',
    });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_ZOMBIE}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('frank', { smart: 'ELITE', sig: 'zb1', mint: TOKEN_ZOMBIE, marketCap: 100000 }));
    assert.strictEqual(lastIntelligence, null, 'solo buy on > 48h zombie token dropped by Anti-Zombie gate');

    // Solo SMART_MONEY on $100K token with only $8K liquidity (< 15%) -> dropped by Liquidity Depth gate
    (lastIntelligence as any) = null;
    ConvergenceDetector.tokenInfoFetcher = async () => ({
      marketCap: 100000,
      liquidityUsd: 8000, // only 8% liquidity
      ageMs: 5 * 3600 * 1000, // 5 hours old
      source: 'dexscreener',
    });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_LOW_LIQ}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('frank', { smart: 'ELITE', sig: 'lq1', mint: TOKEN_LOW_LIQ, marketCap: 100000 }));
    assert.strictEqual(lastIntelligence, null, 'solo SMART_MONEY on fragile liquidity token dropped by Liquidity Depth gate');

    console.log('✅ Test 12 - Anti-Zombie (> 48h) and Liquidity Depth (< 15%) gates passed');
 
    // ── Test 13: Solo SMART_MONEY Super Alpha Quality Gate (Option 3: QS >= 95) ───
    const TOKEN_SOLO_SM = '3uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofSM';
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 100000, source: 'dexscreener' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_SOLO_SM}`, true);

    // Solo buyer with QS = 85 (TRUSTED) -> HELD for convergence (no alert yet)
    (lastIntelligence as any) = null;
    await ConvergenceDetector.registerFomoBuy(mkEvent('trusted_tim', { smart: 'TRUSTED', sig: 'tt1', mint: TOKEN_SOLO_SM, marketCap: 100000, qualityScore: 85 }));
    assert.strictEqual(lastIntelligence, null, 'solo buyer with QS 85 < 95 held for convergence');

    // 2nd buyer arrives on same token -> immediately emits alert as CONVERGENCE
    await ConvergenceDetector.registerFomoBuy(mkEvent('standard_pete', { sig: 'sp1', mint: TOKEN_SOLO_SM, marketCap: 100000 }));
    assert.strictEqual((lastIntelligence as any)?.signalClass, 'FOMO_SMART_MONEY', '2nd buyer arrives -> confirmed convergence alert emitted');

    // Solo Super Alpha buyer with QS = 98 (ELITE) -> emitted immediately as SMART_MONEY
    const TOKEN_SUPER_ALPHA = '5uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofSA';
    (lastIntelligence as any) = null;
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 100000, source: 'dexscreener' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_SUPER_ALPHA}`, true);
    await ConvergenceDetector.registerFomoBuy(mkEvent('super_alpha_sam', { smart: 'ELITE', sig: 'sa1', mint: TOKEN_SUPER_ALPHA, marketCap: 100000, qualityScore: 98 }));
    assert.strictEqual((lastIntelligence as any)?.signalClass, 'SMART_MONEY', 'solo Super Alpha buyer (QS 98 >= 95) emits SMART_MONEY immediately');

    console.log('✅ Test 13 - Solo SMART_MONEY Super Alpha Quality Gate (QS >= 95) passed');

    // ── Test 14: Extended Anti-Zombie (> 72h) & Convergence Ceiling ($400K) ───
    const TOKEN_MASSIVE = '8uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofMV';
    const TOKEN_ANCIENT = '2uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofAN';
    reset(); freshFilter();

    // 2 standard buyers on $500K token without Super Alpha -> dropped by Convergence Ceiling ($400K)
    ConvergenceDetector.tokenInfoFetcher = async () => ({ marketCap: 500000, source: 'dexscreener' });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_MASSIVE}`, true);
    (lastIntelligence as any) = null;
    await ConvergenceDetector.registerFomoBuy(mkEvent('buyer_a', { sig: 'ba1', mint: TOKEN_MASSIVE, marketCap: 500000, qualityScore: 70 }));
    await ConvergenceDetector.registerFomoBuy(mkEvent('buyer_b', { sig: 'bb1', mint: TOKEN_MASSIVE, marketCap: 500000, qualityScore: 70 }));
    assert.strictEqual(lastIntelligence, null, 'multi-buyer convergence on > $400K token without Super Alpha dropped');

    // 2 buyers on 100h old token without Super Alpha -> dropped by Extended Anti-Zombie Gate (> 72h)
    reset(); freshFilter();
    ConvergenceDetector.tokenInfoFetcher = async () => ({
      marketCap: 100000,
      ageMs: 100 * 3600 * 1000, // 100 hours old
      source: 'dexscreener'
    });
    CacheManager.analysisLockCache.set(`safety_${TOKEN_ANCIENT}`, true);
    (lastIntelligence as any) = null;
    await ConvergenceDetector.registerFomoBuy(mkEvent('buyer_c', { sig: 'bc1', mint: TOKEN_ANCIENT, marketCap: 100000, qualityScore: 80 }));
    await ConvergenceDetector.registerFomoBuy(mkEvent('buyer_d', { sig: 'bd1', mint: TOKEN_ANCIENT, marketCap: 100000, qualityScore: 80 }));
    assert.strictEqual(lastIntelligence, null, 'multi-buyer on > 72h ancient token without Super Alpha dropped');

    console.log('✅ Test 14 - Convergence Ceiling ($400K) and Extended Anti-Zombie (> 72h) gates passed');

    console.log('\n🎉 ALL FomoSignalClassification TESTS PASSED!');
  } finally {
    restoreStubs();
    for (const t of (ConvergenceDetector as any).persistTimers.values()) clearTimeout(t);
    (ConvergenceDetector as any).persistTimers.clear();
    (ConvergenceDetector as any).buffer.clear();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
