import assert from 'assert';
import FomoBuyRecord from '../../models/FomoBuyRecord';
import FomoSignalRoi from '../../models/FomoSignalRoi';
import SmartWallet from '../../models/SmartWallet';
import SignalSourceModeConfig from '../../models/SignalSourceModeConfig';
import { WeeklyClassReportCron } from '../../workers/WeeklyClassReportCron';
import { logger } from '../../shared/logger';

// Stub logger so the cron construction stays quiet.
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

/**
 * Guards the two defects that made the class report untrustworthy:
 *
 *  1. It measured ONLY the feed (`fomo_feed_signal`), hiding the on-chain
 *     monitor that is the authoritative realtime source — so the class
 *     that actually dominates the channel was never in the report.
 *  2. It printed a WR percentage next to the FULL signal count. A class with
 *     231 signals and ONE resolved token read as "231 signals · 100.0% WR".
 *
 * The report is what the free-channel routing decision is based on, so a
 * regression here silently re-introduces a wrong policy.
 */
async function runTests() {
  console.log('🧪 Starting ClassReportIntegrity Unit Tests...');

  const now = Date.now();
  const SMART_MINTS = 20;
  const SOLO_SMART = (i: number) => `SMART_MINT_${i}`;
  const FOMO_MINT = 'FOMO_MINT_1';

  const buys: any[] = [];
  // 20 solo smart-money tokens (single ELITE buyer, tiny size => SMART_MONEY).
  for (let i = 0; i < SMART_MINTS; i++) {
    buys.push({
      handle: 'traderSmart',
      wallet: 'WALLET_SMART',
      tokenMint: SOLO_SMART(i),
      tokenSymbol: `SM${i}`,
      detectedAt: new Date(now - 60 * 60 * 1000),
      solSpent: 0.1, // below the 0.5 conviction threshold => NOT MOON_TOKEN
      smartWalletReputation: 'ELITE',
      marketCap: 20000,
      source: 'fomo_wallet_monitor',
    });
  }
  // One plain FOMO token (single non-smart buyer) that LOST.
  buys.push({
    handle: 'traderPlain',
    wallet: 'WALLET_PLAIN',
    tokenMint: FOMO_MINT,
    tokenSymbol: 'PLAIN',
    detectedAt: new Date(now - 60 * 60 * 1000),
    solSpent: 0.1,
    smartWalletReputation: 'OBSERVED',
    marketCap: 20000,
    source: 'fomo_feed_signal',
  });

  // Only ONE of the 20 smart tokens has a resolved outcome (+50%). The old
  // report rendered this as "20 signals · 100.0% WR".
  const rois = [
    { mint: SOLO_SMART(0), symbol: 'SM0', initialMarketCap: 20000, latestMarketCap: 30000, latestRoi: 50, maxRoi: 50 },
    { mint: FOMO_MINT, symbol: 'PLAIN', initialMarketCap: 20000, latestMarketCap: 14000, latestRoi: -30, maxRoi: -30 },
  ];

  let capturedFilter: any = null;
  (FomoBuyRecord as any).find = (filter: any) => {
    capturedFilter = filter;
    return { sort: () => ({ lean: async () => buys }) };
  };
  (FomoSignalRoi as any).find = () => ({ lean: async () => rois });
  let capturedSmartWalletProjection: string | undefined;
  (SmartWallet as any).find = () => ({
    select: (projection: string) => {
      capturedSmartWalletProjection = projection;
      return {
        lean: async () => [
          { address: 'WALLET_SMART', reputation: 'ELITE', qualityScore: 99, winRate: 0.8, tradesObserved: 50 },
        ],
      };
    },
  });
  (SignalSourceModeConfig as any).findOne = () => ({ lean: async () => ({ topTraders: [] }) });

  const cron = new WeeklyClassReportCron();
  const text = await cron.generateReportText(1);

  // ── Test 1 - BOTH signal paths are measured ─────────────────────────
  // Measuring only the feed is what hid the path that actually emits.
  assert.ok(capturedFilter, 'Test 1: FomoBuyRecord.find was called');
  assert.deepStrictEqual(
    capturedFilter.source.$in,
    ['fomo_feed_signal', 'fomo_wallet_monitor'],
    'Test 1: the report must measure the feed AND the on-chain monitor'
  );
  console.log('✅ Test 1 - Both signal paths are measured (feed + monitor)');

  // ── Test 1b - SmartWallet se carga con PROYECCIÓN ───────────────────
  // El cron solo lee estos campos; traer el documento completo de ~1100 wallets
  // al heap de pulse-crons es gratis de evitar.
  assert.ok(
    capturedSmartWalletProjection &&
      ['address', 'fomoHandle', 'reputation', 'winRate', 'tradesObserved', 'qualityScore'].every(
        (f) => capturedSmartWalletProjection!.includes(f)
      ),
    'Test 1b: SmartWallet.find debe proyectar los campos que el reporte usa'
  );
  console.log('✅ Test 1b - SmartWallet se carga con proyección (no el documento completo)');

  // ── Test 2 - No WR is ever printed without its resolved sample ──────
  // This is the exact defect: "% WR" shown against the full signal count. The
  // label may vary ("WR peak>0", future definitions), so the invariant is
  // structural: EVERY occurrence of WR must be followed, on the same line, by
  // its (W/L) sample.
  const wrTotal = (text.match(/WR\b/g) || []).length;
  const wrWithSample = (text.match(/WR[^\n]*\(\d+W\/\d+L\)/g) || []).length;
  assert.ok(wrTotal > 0, 'Test 2: the report prints at least one WR');
  assert.strictEqual(
    wrWithSample,
    wrTotal,
    `Test 2: every WR must carry its (W/L) sample — found ${wrTotal} WR but only ${wrWithSample} with a sample`
  );
  console.log('✅ Test 2 - Every WR is printed with its resolved sample');

  // ── Test 2b - The exit rule never fabricates a WR without samples ───
  // Our fixtures carry no ROI path, so the rule must say so rather than print
  // an empty 0% (or worse, reuse the peak>0 figure under a new label).
  assert.ok(
    text.includes('no samples yet'),
    'Test 2b: with no sampled path the rule must report "no samples yet"'
  );
  console.log('✅ Test 2b - The exit rule reports "no samples yet" instead of inventing a WR');

  // ── Test 3 - The 20-signal / 1-resolved class is honest ─────────────
  // It must show the 20 signals AND the sample of 1, never "20 · 100% WR".
  assert.ok(
    text.includes('<b>20</b> signals · evaluated <b>1</b>'),
    'Test 3: the class line must expose signals AND the resolved sample'
  );
  assert.ok(
    /<b>100\.0%<\/b> WR[^\n]*\(1W\/0L\)/.test(text),
    'Test 3: the WR must be qualified by the 1-token sample'
  );
  assert.ok(
    !text.includes('signals · <b>100.0%</b> WR'),
    'Test 3: the old "N signals · 100% WR" form must be gone'
  );
  console.log('✅ Test 3 - A 1-of-20 sample reads as 1W/0L, not "100% WR"');

  // ── Test 4 - A losing class still reports its real record ───────────
  assert.ok(
    /<b>0\.0%<\/b> WR[^\n]*\(0W\/1L\)/.test(text),
    'Test 4: the losing class must show 0W/1L'
  );
  console.log('✅ Test 4 - A losing class reports 0W/1L honestly');

  // ── Test 5 - The totals separate issued from resolved ───────────────
  assert.ok(
    text.includes('Signals issued:') && text.includes('resolved with ROI:'),
    'Test 5: totals must separate signals issued from signals resolved'
  );
  console.log('✅ Test 5 - Totals separate issued signals from resolved ones');

  console.log('\n🎉 ALL ClassReportIntegrity TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
