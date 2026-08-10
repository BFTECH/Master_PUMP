import assert from 'assert';
import mongoose from 'mongoose';
import { OnChainDiscoverySource } from '../engines/discovery/OnChainDiscoverySource';
import { ConvergenceDetector } from '../engines/smartMoney/ConvergenceDetector';
import WalletProfile from '../models/WalletProfile';
import SmartWallet from '../models/SmartWallet';

async function runTests() {
  console.log('🧪 Starting Wallet Intelligence & Convergence Pipeline Unit Tests...');

  // Connect to test/in-memory or local mongo
  const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump_test';
  await mongoose.connect(mongoUri);

  // Clear collections for clean test state
  await WalletProfile.deleteMany({});
  await SmartWallet.deleteMany({});

  // Reset internal knownSmartWallets cache if needed
  (OnChainDiscoverySource as any).knownSmartWallets = new Set<string>();

  // Helper spy for ConvergenceDetector.registerSmartMoneyBuy
  let registerCallCount = 0;
  let lastRegisterArgs: any = null;
  const originalRegister = ConvergenceDetector.registerSmartMoneyBuy;
  ConvergenceDetector.registerSmartMoneyBuy = async (mint: string, wallet: string, mc: number) => {
    registerCallCount++;
    lastRegisterArgs = { mint, wallet, mc };
  };

  try {
    // ── Test A: WalletProfile ELITE Resolution ──
    const eliteWallet = 'TEST_ELITE_WALLET_11111111111111111111111';
    await WalletProfile.create({
      wallet: eliteWallet,
      historicalParticipations: 6,
      winRate20pct: 0.80,
      medianROI24h: 1.20
    });

    const intelA = await OnChainDiscoverySource.resolveWalletIntelligence(eliteWallet);
    assert.strictEqual(intelA.reputation, 'ELITE', 'Test A Failed: Expected ELITE reputation');
    assert.strictEqual(intelA.source, 'walletprofile', 'Test A Failed: Expected walletprofile source');
    console.log('✅ Test A Passed: WalletProfile ELITE resolved correctly');

    // ── Test B: processTrade Integration (BUY vs SELL) ──
    registerCallCount = 0;
    // B1: SELL trade should NOT call registerSmartMoneyBuy
    await OnChainDiscoverySource.processTrade(eliteWallet, 'MINT_1', false, 50000);
    assert.strictEqual(registerCallCount, 0, 'Test B1 Failed: SELL trade should NOT trigger registerSmartMoneyBuy');

    // B2: BUY trade SHOULD call registerSmartMoneyBuy once
    await OnChainDiscoverySource.processTrade(eliteWallet, 'MINT_1', true, 50000);
    assert.strictEqual(registerCallCount, 1, 'Test B2 Failed: BUY trade should trigger registerSmartMoneyBuy once');
    assert.strictEqual(lastRegisterArgs.wallet, eliteWallet);
    console.log('✅ Test B Passed: BUY triggers registerSmartMoneyBuy while SELL is ignored');

    // ── Test C: WalletProfile TRUSTED Resolution ──
    const trustedWallet = 'TEST_TRUSTED_WALLET_222222222222222222222';
    await WalletProfile.create({
      wallet: trustedWallet,
      historicalParticipations: 4,
      winRate20pct: 0.65,
      medianROI24h: 0.60
    });

    const intelC = await OnChainDiscoverySource.resolveWalletIntelligence(trustedWallet);
    assert.strictEqual(intelC.reputation, 'TRUSTED', 'Test C Failed: Expected TRUSTED reputation');
    console.log('✅ Test C Passed: WalletProfile TRUSTED resolved correctly');

    // ── Test D: Legacy SmartWallet Schema ({ wallet: "..." }) ──
    const legacyWallet = 'TEST_LEGACY_SMARTWALLET_33333333333333333';
    await SmartWallet.collection.insertOne({
      wallet: legacyWallet,
      reputation: 'ELITE',
      winrate: 80
    });

    const intelD = await OnChainDiscoverySource.resolveWalletIntelligence(legacyWallet);
    assert.strictEqual(intelD.reputation, 'ELITE', 'Test D Failed: Expected ELITE from legacy SmartWallet field');
    assert.strictEqual(intelD.source, 'smartwallet');
    console.log('✅ Test D Passed: Legacy SmartWallet schema resolved correctly');

    // ── Test E: New SmartWallet Schema ({ address: "..." }) ──
    const newSchemaWallet = 'TEST_NEW_SMARTWALLET_4444444444444444444';
    await SmartWallet.create({
      address: newSchemaWallet,
      wallet: newSchemaWallet,
      reputation: 'TRUSTED'
    });

    const intelE = await OnChainDiscoverySource.resolveWalletIntelligence(newSchemaWallet);
    assert.strictEqual(intelE.reputation, 'TRUSTED', 'Test E Failed: Expected TRUSTED from new SmartWallet schema');
    assert.strictEqual(intelE.source, 'smartwallet');
    console.log('✅ Test E Passed: New SmartWallet schema resolved correctly');

    // ── Test F: Unknown Wallet ──
    const unknownWallet = 'TEST_UNKNOWN_WALLET_555555555555555555555';
    registerCallCount = 0;
    const intelF = await OnChainDiscoverySource.resolveWalletIntelligence(unknownWallet);
    assert.strictEqual(intelF.reputation, 'unknown');
    assert.strictEqual(intelF.source, 'unknown');

    await OnChainDiscoverySource.processTrade(unknownWallet, 'MINT_X', true, 50000);
    assert.strictEqual(registerCallCount, 0, 'Test F Failed: Unknown wallet should NOT call registerSmartMoneyBuy');
    console.log('✅ Test F Passed: Unknown wallet returns unknown and skips registerSmartMoneyBuy');

    // ── Test G: WalletProfile Below Thresholds ──
    const weakWallet = 'TEST_WEAK_WALLET_66666666666666666666666';
    await WalletProfile.create({
      wallet: weakWallet,
      historicalParticipations: 10,
      winRate20pct: 0.30, // Below 0.60
      medianROI24h: 2.00
    });

    registerCallCount = 0;
    const intelG = await OnChainDiscoverySource.resolveWalletIntelligence(weakWallet);
    assert.strictEqual(intelG.reputation, 'OBSERVED', 'Test G Failed: Expected OBSERVED for weak profile');

    await OnChainDiscoverySource.processTrade(weakWallet, 'MINT_Y', true, 50000);
    assert.strictEqual(registerCallCount, 0, 'Test G Failed: Weak WalletProfile must NOT trigger registerSmartMoneyBuy');
    console.log('✅ Test G Passed: Weak WalletProfile resolves as OBSERVED and skips Convergence');

    // ── Test H: Hierarchy Conflict Resolution ──
    // H1: WalletProfile (OBSERVED) vs SmartWallet (TRUSTED) -> WalletProfile primary wins -> OBSERVED
    const conflictH1 = 'TEST_CONFLICT_H1_777777777777777777777777';
    await WalletProfile.create({
      wallet: conflictH1,
      historicalParticipations: 2,
      winRate20pct: 0.20,
      medianROI24h: 0.10
    });
    await SmartWallet.create({
      address: conflictH1,
      wallet: conflictH1,
      reputation: 'TRUSTED'
    });

    const intelH1 = await OnChainDiscoverySource.resolveWalletIntelligence(conflictH1);
    assert.strictEqual(intelH1.reputation, 'OBSERVED', 'Test H1 Failed: WalletProfile primary MUST override SmartWallet');
    assert.strictEqual(intelH1.source, 'walletprofile');

    // H2: WalletProfile (ELITE) vs SmartWallet (OBSERVED) -> WalletProfile primary wins -> ELITE
    const conflictH2 = 'TEST_CONFLICT_H2_888888888888888888888888';
    await WalletProfile.create({
      wallet: conflictH2,
      historicalParticipations: 10,
      winRate20pct: 0.90,
      medianROI24h: 3.00
    });
    await SmartWallet.create({
      address: conflictH2,
      wallet: conflictH2,
      reputation: 'OBSERVED'
    });

    const intelH2 = await OnChainDiscoverySource.resolveWalletIntelligence(conflictH2);
    assert.strictEqual(intelH2.reputation, 'ELITE', 'Test H2 Failed: WalletProfile primary MUST resolve ELITE');
    assert.strictEqual(intelH2.source, 'walletprofile');
    console.log('✅ Test H Passed: Hierarchy conflicts correctly prioritize WalletProfile');

    console.log('\n🎉 ALL 8 UNIT TESTS PASSED SUCCESSFULLY!');

  } finally {
    // Restore spy
    ConvergenceDetector.registerSmartMoneyBuy = originalRegister;
    await WalletProfile.deleteMany({});
    await SmartWallet.deleteMany({});
    await mongoose.disconnect();
  }
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
