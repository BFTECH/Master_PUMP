import assert from 'assert';
import { HeliusProvider } from '../../providers/HeliusProvider';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { CacheManager } from '../../shared/cache';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';
import { fetchTokenInfo } from '../../engines/fomo/FomoMarketCap';

/**
 * Holder count in the token enrichment (alert evidence block).
 *
 * Background: the alert prints `Holders: <n>`, and both REST sources of that
 * number died — pump.fun removed `holder_count` from its coin payload and
 * RugCheck answers `totalHolders: 0` for every mint (verified live 2026-09-19),
 * so the line read "N/A" for every signal. The count now comes from the chain
 * through HeliusProvider.getHolderCount, which is the one call in the
 * enrichment that is NOT free — hence these tests pin down WHEN it runs:
 *   - only when no free source answered,
 *   - only when the caller asked for it (the signal path),
 *   - never when FOMO_HOLDERS_RPC=false,
 * and that a failure degrades to "N/A" instead of inventing a number.
 */

logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const MINT = '9DSTb1BCRUkTAgxKSPx9Zmgx3pfUxVGvnivSNACVhfBs';

// ── Minimal mocking utility (same pattern as the other FOMO tests) ──────────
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

// ── Fake network ────────────────────────────────────────────────────────────
const originalFetch = global.fetch;
let rpcCalls: any[] = [];
let rpcOwner: string | null = TOKEN_2022_PROGRAM;
let rpcPage: any = { count: 348 };

const ok = (json: any) => Promise.resolve({ ok: true, status: 200, json: async () => json } as any);

function pumpFunPayload(extra: Record<string, any> = {}) {
  return {
    usd_market_cap: 25000,
    symbol: 'STUB',
    name: 'Stub Token',
    total_supply: 1_000_000_000_000_000,
    ...extra,
  };
}

function installFetch(opts: { pumpFun?: any | null; dex?: any | null } = {}) {
  const pumpFun = opts.pumpFun === undefined ? pumpFunPayload() : opts.pumpFun;
  const dex = opts.dex === undefined ? null : opts.dex;

  (global as any).fetch = async (url: any, init?: any) => {
    const u = String(url);
    if (u.includes('pump.fun')) {
      return pumpFun ? ok(pumpFun) : ({ ok: false, status: 404, json: async () => ({}) } as any);
    }
    if (u.includes('dexscreener')) {
      return dex ? ok(dex) : ({ ok: false, status: 404, json: async () => ({}) } as any);
    }
    if (u.includes('rugcheck')) {
      // Production reality: RugCheck answers 0 for every mint (fresh launches
      // included), which must NOT be reported as a holder count.
      return ok({ totalHolders: 0 });
    }
    if (u.includes('stub.helius')) {
      const body = JSON.parse(init.body);
      rpcCalls.push(body);
      if (body.method === 'getAccountInfo') {
        return ok({ result: { value: rpcOwner ? { owner: rpcOwner } : null } });
      }
      if (body.method === 'getProgramAccountsV2') {
        return ok({ result: rpcPage });
      }
      return ok({ result: null });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
}

async function runTests() {
  console.log('🧪 Starting HolderCountEnrichment Tests...');

  stubObj(RpcPoolManager, 'getHeliusUrl', () => 'https://stub.helius/rpc');

  const reset = () => {
    rpcCalls = [];
    rpcOwner = TOKEN_2022_PROGRAM;
    rpcPage = { count: 348 };
    CacheManager.holderCountCache.clear();
  };

  try {
    // ── Test 1: the count is read from one program-account page ──────────────
    reset();
    installFetch();
    assert.strictEqual(await HeliusProvider.getHolderCount(MINT), 348, 'Test 1: count from the V2 page');
    assert.deepStrictEqual(
      rpcCalls.map((c) => c.method),
      ['getAccountInfo', 'getProgramAccountsV2'],
      'Test 1: mint owner first, then the account page of that program'
    );
    assert.strictEqual(
      rpcCalls[1].params[0],
      TOKEN_2022_PROGRAM,
      'Test 1: the scan targets the program that actually owns the mint'
    );
    assert.deepStrictEqual(
      rpcCalls[1].params[1].filters,
      [{ memcmp: { offset: 0, bytes: MINT } }],
      'Test 1: holders are filtered by the mint at offset 0'
    );
    console.log('✅ Test 1 - holder count read from one token-program page');

    // ── Test 2: a page that does not contain the whole set is NOT a total ────
    reset();
    installFetch();
    rpcPage = { count: 1000, paginationKey: 'next' };
    assert.strictEqual(
      await HeliusProvider.getHolderCount(MINT),
      undefined,
      'Test 2: paginated set → undefined (count would be a page size, not a total)'
    );
    console.log('✅ Test 2 - a truncated (paginated) set reports UNKNOWN, never a partial number');

    // ── Test 3: only token programs are scanned ─────────────────────────────
    reset();
    installFetch();
    rpcOwner = 'PumpFunProgram1111111111111111111111111111111';
    assert.strictEqual(await HeliusProvider.getHolderCount(MINT), undefined, 'Test 3: non-token owner → undefined');
    assert.strictEqual(rpcCalls.length, 1, 'Test 3: no account scan for a non-token program');
    console.log('✅ Test 3 - a mint that is not an SPL/Token-2022 mint is not scanned');

    // ── Test 4: the signal path gets holders (pump.fun REST had none) ────────
    reset();
    installFetch();
    const signal = await fetchTokenInfo(MINT, { holders: true });
    assert.strictEqual(signal.holders, 348, 'Test 4: holders resolved on-chain for the alert');
    assert.strictEqual(signal.marketCap, 25000, 'Test 4: marketCap still comes from pump.fun');
    assert.strictEqual(signal.source, 'pump.fun', 'Test 4: source unchanged');
    assert.strictEqual(rpcCalls.length, 2, 'Test 4: exactly the two holder-count calls');
    console.log('✅ Test 4 - signal path (holders: true) resolves the count on-chain');

    // ── Test 5: the ROI tracker path costs no RPC credits ───────────────────
    reset();
    installFetch();
    const roi = await fetchTokenInfo(MINT);
    assert.strictEqual(roi.holders, undefined, 'Test 5: no holders when not requested');
    assert.strictEqual(roi.marketCap, 25000, 'Test 5: marketCap unaffected');
    assert.strictEqual(rpcCalls.length, 0, 'Test 5: no on-chain scan without the opt-in');
    console.log('✅ Test 5 - the default (ROI tracker) path makes no RPC call');

    // ── Test 6: a free REST count wins (no credits spent) ───────────────────
    reset();
    installFetch({ pumpFun: pumpFunPayload({ holder_count: 512 }) });
    const withRest = await fetchTokenInfo(MINT, { holders: true });
    assert.strictEqual(withRest.holders, 512, 'Test 6: pump.fun count preferred when present');
    assert.strictEqual(rpcCalls.length, 0, 'Test 6: no scan when a free source answered');
    console.log('✅ Test 6 - a REST holder count short-circuits the on-chain scan');

    // ── Test 7: RugCheck's 0 is NOT a holder count ──────────────────────────
    reset();
    installFetch({
      pumpFun: null,
      dex: { pairs: [{ marketCap: 60000, baseToken: { symbol: 'DEX' }, liquidity: { usd: 9000 } }] },
    });
    const noPumpFun = await fetchTokenInfo(MINT, { holders: true });
    assert.strictEqual(noPumpFun.source, 'dexscreener', 'Test 7: DexScreener branch reached');
    assert.strictEqual(noPumpFun.holders, 348, 'Test 7: holders still resolved on-chain (RugCheck 0 ignored)');
    console.log('✅ Test 7 - RugCheck\'s `totalHolders: 0` is ignored, DexScreener path still gets the count');

    // ── Test 8: an unreadable count degrades to N/A, never to a fake number ──
    reset();
    installFetch();
    rpcPage = { count: 1000, paginationKey: 'next' };
    const unknown = await fetchTokenInfo(MINT, { holders: true });
    assert.strictEqual(unknown.holders, undefined, 'Test 8: unknown holder count stays undefined → "N/A"');
    assert.strictEqual(unknown.marketCap, 25000, 'Test 8: the rest of the evidence is intact');
    console.log('✅ Test 8 - an unreadable count degrades to N/A without losing the other facts');

    // ── Test 9: FOMO_HOLDERS_RPC=false turns the scan off without a deploy ──
    reset();
    installFetch();
    const previous = config.fomoHoldersRpc;
    (config as any).fomoHoldersRpc = false;
    try {
      const disabled = await fetchTokenInfo(MINT, { holders: true });
      assert.strictEqual(disabled.holders, undefined, 'Test 9: kill-switch leaves holders unknown');
      assert.strictEqual(rpcCalls.length, 0, 'Test 9: kill-switch makes no RPC call');
    } finally {
      (config as any).fomoHoldersRpc = previous;
    }
    console.log('✅ Test 9 - FOMO_HOLDERS_RPC=false disables the scan');

    // ── Test 10: a successful count is cached (bursts of buys cost one scan) ─
    reset();
    installFetch();
    await HeliusProvider.getHolderCount(MINT);
    const callsAfterFirst = rpcCalls.length;
    assert.strictEqual(await HeliusProvider.getHolderCount(MINT), 348, 'Test 10: cached value is served');
    assert.strictEqual(rpcCalls.length, callsAfterFirst, 'Test 10: no repeat scan inside the TTL');
    console.log('✅ Test 10 - repeat lookups inside the TTL are served from cache');

    console.log('\n🎉 ALL HolderCountEnrichment TESTS PASSED!');
  } finally {
    (global as any).fetch = originalFetch;
    restoreStubs();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
