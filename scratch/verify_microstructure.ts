import { connectDB } from '../src/utils/db';
import { MicrostructureAnalyzer } from '../src/engines/alpha/MicrostructureAnalyzer';
import { QueueManager } from '../src/queue/QueueManager';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';
import { logger } from '../src/shared/logger';

async function main() {
  console.log('=== VERIFYING TIER 2 MICROSTRUCTURE FIXES ===\n');

  // 1. Connect to MongoDB and Redis
  await connectDB();
  const redis = QueueManager.getRedisConnection();
  console.log('✅ Connected to MongoDB and Redis.');

  // 2. Fetch a token with trades to use for verification
  const testToken = await Token.findOne({ status: { $in: ['candidate', 'promising'] } }).lean();
  if (!testToken) {
    console.log('⚠️ No candidate or promising token found in MongoDB. Trying to find any token.');
  }
  
  const token = testToken || await Token.findOne({}).lean();
  if (!token) {
    console.log('❌ No tokens found in the database. Cannot run verification.');
    process.exit(1);
  }
  
  console.log(`🔹 Testing with Token: ${token.symbol} (${token.mint})`);

  // 3. Reconstruct unique buyer wallets
  const trades = await Trade.find({ mint: token.mint, side: 'buy' }).lean();
  const buyerWallets = trades.map(t => t.wallet);
  console.log(`   - Found ${buyerWallets.length} buy trades.`);

  // 4. Test 1: Wallet Age and Activity Estimation (Paso 2.2)
  console.log('\n--- Test 1: Wallet Age and Activity Microstructure ---');
  try {
    const result = await MicrostructureAnalyzer.calculateWalletMicrostructure(buyerWallets.slice(0, 5));
    console.log(`   - Age Score (Median): ${result.ageScore.toFixed(4)} (1.0 = older, 0.0 = brand new)`);
    console.log(`   - Activity Score (Median): ${result.activityScore.toFixed(4)} (1.0 = highly active, 0.0 = inactive)`);
    console.log('   ✅ Wallet microstructure calculation worked successfully.');
  } catch (err: any) {
    console.error('   ❌ Wallet age/activity calculation failed:', err.message);
  }

  // 5. Test 2: Trade Size Entropy (Paso 2.2 - Quantile-based)
  console.log('\n--- Test 2: Trade Size Entropy ---');
  try {
    const buyAmounts = trades.map(t => t.amountSol);
    const entropy = await MicrostructureAnalyzer.calculateTradeSizeEntropy(buyAmounts);
    console.log(`   - Trade Size Entropy Score: ${entropy.toFixed(4)} (0.0 = uniform size/bots, 1.0 = high diversity/humans)`);
    console.log('   ✅ Trade size entropy calculation worked successfully.');
  } catch (err: any) {
    console.error('   ❌ Trade size entropy calculation failed:', err.message);
  }

  // 6. Test 3: Redis-backed Cross-Token Overlap (Paso 2.2 / 2.3)
  console.log('\n--- Test 3: Cross-Token Overlap via Redis Set ---');
  try {
    const mockRugMint = 'MockRugMint' + Math.random().toString(36).substring(7);
    
    // Simulate some trades for mock token
    const mockWallets = buyerWallets.slice(0, 3);
    if (mockWallets.length === 0) {
      mockWallets.push('mock_wallet_1', 'mock_wallet_2');
    }
    
    console.log(`   - Simulating rugged token ${mockRugMint} with wallets:`, mockWallets);
    
    // Save simulated trades in DB
    await Trade.insertMany(mockWallets.map(w => ({
      mint: mockRugMint,
      wallet: w,
      side: 'buy',
      amountSol: 1.0,
      amountToken: 1000,
      timestamp: new Date(),
      source: 'pumpportal'
    })));

    // Register token in Redis rug list
    console.log('   - Calling registerRuggedToken...');
    await MicrostructureAnalyzer.registerRuggedToken(mockRugMint);

    // Calculate overlap of the current test token
    console.log('   - Calling calculateCrossTokenOverlap...');
    const overlap = await MicrostructureAnalyzer.calculateCrossTokenOverlap(buyerWallets.length > 0 ? buyerWallets : mockWallets);
    console.log(`   - Cross-Token Overlap Ratio: ${overlap.toFixed(4)}`);
    
    // Clean up mock trades
    await Trade.deleteMany({ mint: mockRugMint });
    // Clean up Redis set
    await redis.del('radar:rug_wallets');
    console.log('   ✅ Redis precomputed overlap calculation worked successfully.');
  } catch (err: any) {
    console.error('   ❌ Cross-token overlap test failed:', err.message);
  }

  console.log('\n=== VERIFICATION RUN COMPLETED ===');
  process.exit(0);
}

main().catch(err => {
  console.error('Fatal error in verify script:', err);
  process.exit(1);
});
