import assert from 'assert';
import mongoose from 'mongoose';
import { signalSourceGate } from '../../engines/fomo/SignalSourceGate';
import { signalSourceModeService } from '../../engines/fomo/SignalSourceModeService';
import FomoWatchlist from '../../models/FomoWatchlist';
import SignalSourceModeConfig from '../../models/SignalSourceModeConfig';

// IMPORTANT: test DB, never production. Do NOT use process.env.MONGO_URI here.
const TEST_DB = 'mongodb://127.0.0.1:27017/master_pump_test';

const WATCHED_WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const OTHER_WALLET = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j';
const HANDLE = 'gatewallet';

async function seedWatched(handle: string, wallet: string, enabled = true) {
  await FomoWatchlist.create({
    source: 'fomo',
    type: 'handle',
    handle,
    wallet,
    identityStatus: 'resolved',
    enabled,
    addedBy: 'test',
  });
}

async function runTests() {
  console.log('🧪 Starting SignalSourceGate Unit Tests...');

  await mongoose.connect(TEST_DB);
  await SignalSourceModeConfig.deleteMany({});
  await FomoWatchlist.deleteMany({});

  try {
    // ── 1. ALL SOURCES: everything passes ──────────────────────────────
    await signalSourceModeService.setMode('all_sources', 'test');
    let r = await signalSourceGate.evaluate(OTHER_WALLET, 'test');
    assert.strictEqual(r.allowed, true, 'all_sources must allow any wallet');
    assert.strictEqual(r.reason, 'ALL_SOURCES_MODE');
    console.log('✅ 1. all_sources → ALLOW (ALL_SOURCES_MODE)');

    // ── 2. FOMO ONLY: unknown wallet blocked ───────────────────────────
    await signalSourceModeService.setMode('fomo_only', 'test');
    r = await signalSourceGate.evaluate(WATCHED_WALLET, 'test');
    assert.strictEqual(r.allowed, false, 'fomo_only must block unknown wallet');
    assert.strictEqual(r.reason, 'NOT_IN_FOMO_WATCHLIST');
    console.log('✅ 2. fomo_only → BLOCK unknown (NOT_IN_FOMO_WATCHLIST)');

    // ── 3. FOMO ONLY: watched wallet allowed ───────────────────────────
    await seedWatched(HANDLE, WATCHED_WALLET, true);
    r = await signalSourceGate.evaluate(WATCHED_WALLET, 'test');
    assert.strictEqual(r.allowed, true, 'fomo_only must allow watched wallet');
    assert.strictEqual(r.reason, 'FOMO_VERIFIED');
    console.log('✅ 3. fomo_only → ALLOW watched (FOMO_VERIFIED)');

    // ── 4. FOMO ONLY: disabled wallet blocked (FOMO_DISABLED) ──────────
    await FomoWatchlist.updateOne({ wallet: WATCHED_WALLET }, { enabled: false });
    r = await signalSourceGate.evaluate(WATCHED_WALLET, 'test');
    assert.strictEqual(r.allowed, false, 'fomo_only must block disabled wallet');
    assert.strictEqual(r.reason, 'FOMO_DISABLED');
    await FomoWatchlist.updateOne({ wallet: WATCHED_WALLET }, { enabled: true });
    console.log('✅ 4. fomo_only → BLOCK disabled (FOMO_DISABLED)');

    // ── 5. SINGLE ELITE: watched allowed, unknown blocked ──────────────
    await signalSourceModeService.setMode('single_elite', 'test');
    r = await signalSourceGate.evaluate(WATCHED_WALLET, 'test');
    assert.strictEqual(r.allowed, true, 'single_elite must allow watched wallet');
    assert.strictEqual(r.reason, 'SINGLE_ELITE_ALLOWED');

    r = await signalSourceGate.evaluate(OTHER_WALLET, 'test');
    assert.strictEqual(r.allowed, false, 'single_elite must block unknown wallet');
    assert.strictEqual(r.reason, 'NOT_IN_FOMO_WATCHLIST');
    console.log('✅ 5. single_elite → ALLOW watched / BLOCK unknown');

    // ── 6. SINGLE HANDLE: no handle selected ───────────────────────────
    await signalSourceModeService.setMode('single_handle', 'test');
    r = await signalSourceGate.evaluate(WATCHED_WALLET, 'test');
    assert.strictEqual(r.allowed, false, 'single_handle without handle must block');
    assert.strictEqual(r.reason, 'NO_HANDLE_SELECTED');
    console.log('✅ 6. single_handle → BLOCK no handle (NO_HANDLE_SELECTED)');

    // ── 7. SINGLE HANDLE: selected wallet allowed ──────────────────────
    await signalSourceModeService.setMode('single_handle', 'test', HANDLE);
    r = await signalSourceGate.evaluate(WATCHED_WALLET, 'test');
    assert.strictEqual(r.allowed, true, 'single_handle must allow selected wallet');
    assert.strictEqual(r.reason, 'SINGLE_HANDLE_ALLOWED');

    r = await signalSourceGate.evaluate(OTHER_WALLET, 'test');
    assert.strictEqual(r.allowed, false, 'single_handle must block non-selected wallet');
    assert.strictEqual(r.reason, 'NOT_SELECTED_HANDLE');
    console.log('✅ 7. single_handle → ALLOW selected / BLOCK other');

    // ── 8. SINGLE HANDLE: selected handle unresolved (no wallet) ───────
    await FomoWatchlist.updateOne({ handle: HANDLE }, { $unset: { wallet: 1 } });
    r = await signalSourceGate.evaluate(WATCHED_WALLET, 'test');
    assert.strictEqual(r.allowed, false, 'single_handle must block unresolved handle');
    assert.strictEqual(r.reason, 'SELECTED_HANDLE_NOT_READY');
    console.log('✅ 8. single_handle → BLOCK unresolved (SELECTED_HANDLE_NOT_READY)');

    console.log('\n🎉 ALL SignalSourceGate TESTS PASSED!');
  } finally {
    await SignalSourceModeConfig.deleteMany({});
    await FomoWatchlist.deleteMany({});
    await mongoose.disconnect();
  }
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
