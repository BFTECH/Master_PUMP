import assert from 'assert';
import mongoose from 'mongoose';
import { signalSourceGate } from '../../engines/fomo/SignalSourceGate';
import FomoIdentity from '../../models/FomoIdentity';
import { FomoWalletIndex } from '../../engines/fomo/FomoWalletIndex';
import { connectTestDb, assertTestDatabase } from '../testDb';

async function runTests() {
  console.log('🧪 Starting Zero External Signal Test...');
  // Throwaway DB only — see src/tests/testDb.ts.
  await connectTestDb('ZeroExternalSignal');
  assertTestDatabase('ZeroExternalSignal');
  await FomoIdentity.deleteMany({});
  
  // Clear index
  FomoWalletIndex.invalidateCache();

  try {
    const UNKNOWN_WALLET = '11111111111111111111111111111111';
    
    // 1. Unknown wallet should be BLOCKED
    let result = await signalSourceGate.evaluate(UNKNOWN_WALLET);
    assert.strictEqual(result.accepted, false, 'Unknown wallet MUST be blocked');
    assert.strictEqual(result.reason, 'NOT_IN_FOMO_INDEX', 'Reason should be NOT_IN_FOMO_INDEX');
    
    // 2. Add FOMO wallet
    const FOMO_WALLET = '22222222222222222222222222222222';
    await FomoIdentity.create({
      wallet: FOMO_WALLET,
      handle: 'fomotester',
      displayName: 'Fomo Tester',
      isActive: true,
      verified: true
    });
    
    // Force cache refresh
    FomoWalletIndex.invalidateCache();
    await FomoWalletIndex.getActiveFomoWallets();
    
    // 3. Evaluate FOMO wallet
    result = await signalSourceGate.evaluate(FOMO_WALLET);
    assert.strictEqual(result.accepted, true, 'FOMO wallet MUST be accepted');
    assert.strictEqual(result.source, 'FOMO', 'Source should be FOMO');
    assert.strictEqual(result.handle, 'fomotester', 'Handle must match');
    
    // 4. Validate again that unknown is blocked
    result = await signalSourceGate.evaluate(UNKNOWN_WALLET);
    assert.strictEqual(result.accepted, false, 'Unknown wallet MUST STILL be blocked');
    
    console.log('✅ Zero External Signal Test Passed! Only verified FOMO wallets from the index are allowed.');
  } finally {
    await FomoIdentity.deleteMany({});
    await mongoose.disconnect();
  }
}

runTests().catch(e => {
  console.error('❌ Test failed:', e);
  process.exit(1);
});
