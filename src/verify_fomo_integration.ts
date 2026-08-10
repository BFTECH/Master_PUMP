import mongoose from 'mongoose';
import { config } from './shared/config';
import WalletProfile from './models/WalletProfile';
import { ConvergenceDetector } from './engines/smartMoney/ConvergenceDetector';
import { CacheManager } from './shared/cache';
import { logger } from './shared/logger';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to DB');

  // Test 1: Fetch 20 real wallets
  const profiles = await WalletProfile.find({ qualityScore: { $gt: 0 } }).limit(20).lean();
  
  if (profiles.length === 0) {
    console.log('No WalletProfiles found for testing');
    process.exit(0);
  }
  
  console.log(`Found ${profiles.length} real WalletProfiles for testing`);
  
  const testMint = 'TestMint1234567890';
  
  for (const profile of profiles) {
    console.log(`\nTesting Wallet: ${profile.wallet}`);
    
    // Inject the wallet into the ConvergenceDetector (simulating a buy)
    await ConvergenceDetector.registerSmartMoneyBuy(testMint, profile.wallet, 50000);
  }
  
  // Wait a moment for any async background stuff
  await new Promise(resolve => setTimeout(resolve, 1000));
  
  console.log('\nConvergence Trigger Check Complete');
  process.exit(0);
}

run().catch(console.error);
