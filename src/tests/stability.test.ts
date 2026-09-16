import assert from 'assert';
import mongoose from 'mongoose';
import { ConvergenceDetector } from '../engines/smartMoney/ConvergenceDetector';
import Token from '../models/Token';
import WalletProfile from '../models/WalletProfile';
import { CacheManager } from '../shared/cache';
import { connectTestDb, assertTestDatabase } from './testDb';

async function runStabilityTests() {
  console.log('🧪 Starting Stability Tests...');

  // NEVER `process.env.MONGO_URI` here: .env points it at PRODUCTION and the
  // `deleteMany({})` below would wipe real collections. See src/tests/testDb.ts.
  await connectTestDb('StabilityTests');
  assertTestDatabase('StabilityTests');

  await Token.deleteMany({});
  await WalletProfile.deleteMany({});
  
  // Create mock profiles
  await WalletProfile.create({
    wallet: 'WALLET_A', historicalParticipations: 10, winRate20pct: 0.8, medianROI24h: 1.5
  });
  await WalletProfile.create({
    wallet: 'WALLET_B', historicalParticipations: 10, winRate20pct: 0.8, medianROI24h: 1.5
  });
  await WalletProfile.create({
    wallet: 'WALLET_C', historicalParticipations: 10, winRate20pct: 0.8, medianROI24h: 1.5
  });

    try {
      // ── Concurrency Test ──
      const testMint = 'TEST_MINT_CONCURRENCY';
      CacheManager.analysisLockCache.delete(testMint);
      (ConvergenceDetector as any).buffer.delete(testMint);
  
      await Promise.all([
        ConvergenceDetector.registerFomoBuy({ tokenMint: testMint, wallet: 'WALLET_A', baseAmount: 50000 } as any),
        ConvergenceDetector.registerFomoBuy({ tokenMint: testMint, wallet: 'WALLET_B', baseAmount: 50000 } as any),
        ConvergenceDetector.registerFomoBuy({ tokenMint: testMint, wallet: 'WALLET_C', baseAmount: 50000 } as any)
      ]);
  
      const bufferItem = (ConvergenceDetector as any).buffer.get(testMint);
      assert.ok(bufferItem, 'Buffer item should exist');
      assert.strictEqual(bufferItem.uniqueBuyers.size, 3, 'All 3 buyers should be registered');
      assert.ok(bufferItem.uniqueBuyers.has('WALLET_A'));
      assert.ok(bufferItem.uniqueBuyers.has('WALLET_B'));
      assert.ok(bufferItem.uniqueBuyers.has('WALLET_C'));
      
      // Test duplicate wallet
      await ConvergenceDetector.registerFomoBuy({ tokenMint: testMint, wallet: 'WALLET_A', baseAmount: 50000 } as any);
      assert.strictEqual(bufferItem.uniqueBuyers.size, 3, 'Duplicate buyer should be ignored');

    console.log('✅ Concurrency Test Passed');

    // ── Token Source Test ──
    const raydiumToken = new Token({
      mint: 'RAYDIUM_TEST', name: 'RT', symbol: 'RT', creator: 'C',
      source: 'raydium'
    });
    await raydiumToken.save();
    
    const orcaToken = new Token({
      mint: 'ORCA_TEST', name: 'OT', symbol: 'OT', creator: 'C',
      source: 'orca'
    });
    await orcaToken.save();
    
    const meteoraToken = new Token({
      mint: 'METEORA_TEST', name: 'MT', symbol: 'MT', creator: 'C',
      source: 'meteora'
    });
    await meteoraToken.save();

    console.log('✅ Token Source Test Passed');

    console.log('\n🎉 ALL STABILITY TESTS PASSED SUCCESSFULLY!');
  } finally {
    await mongoose.disconnect();
  }
}

runStabilityTests().catch((err) => {
  console.error('❌ Stability test suite failed:', err);
  process.exit(1);
});
