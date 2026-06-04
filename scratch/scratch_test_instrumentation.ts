import mongoose from 'mongoose';
import Token from '../src/models/Token';
import { AlphaScoreEngine } from '../src/engines/alpha/AlphaScoreEngine';
import { MetricsCollector } from '../src/shared/metrics';
import { QueueManager } from '../src/queue/QueueManager';
import { config } from '../src/shared/config';

async function testRejectionInstrumentation() {
  console.log('Connecting to MongoDB...');
  await mongoose.connect(config.mongoUri);
  console.log('Connected.');

  const redis = QueueManager.getRedisConnection();
  console.log('Clearing old rejection Redis metrics...');
  const keys = await redis.keys('pulse:metrics:rejections:*');
  if (keys.length > 0) {
    await redis.del(...keys);
    console.log(`Cleared ${keys.length} keys.`);
  }

  const engine = new AlphaScoreEngine();

  // --- Test Case 1: Low quality Candidate (should fail, but NOT because of p_prev) ---
  const mint = 'TEST_MINT_' + Math.random().toString(36).substring(7);
  console.log(`Creating low quality dummy token: ${mint}`);
  const dummy = new Token({
    mint,
    name: 'Test Token',
    symbol: 'TEST',
    creator: 'Test Creator',
    status: 'candidate',
    alphaScore: 0,
    riskScore: 0,
    buyVelocity: 0,
    momentum: 0,
    firstSeenAt: new Date(),
    lastUpdatedAt: new Date(),
    metrics: []
  });
  await dummy.save();

  console.log('\n--- Running scoring on Candidate token (should fail to promote to Promising) ---');
  await engine.calculateScore(mint);

  // Retrieve token and verify lastRejection
  const tCandidate = await Token.findOne({ mint });
  console.log('Candidate rejection field in DB (should NOT be p_prev):', JSON.stringify(tCandidate?.lastRejection, null, 2));

  // Verify candidate redis keys
  const rejKeys = await redis.keys('pulse:metrics:rejections:candidate_to_promising:*');
  console.log('\nRedis rejection counters (candidate):');
  for (const k of rejKeys) {
    const val = await redis.get(k);
    console.log(`  ${k} -> ${val}`);
  }

  // --- Test Case 2: High quality Candidate (should transition to Promising immediately) ---
  const hqMint = 'TEST_HQ_MINT_' + Math.random().toString(36).substring(7);
  console.log(`\nCreating High Quality dummy token: ${hqMint}`);
  const hqDummy = new Token({
    mint: hqMint,
    name: 'HQ Test Token',
    symbol: 'HQTEST',
    creator: 'Test Creator',
    status: 'candidate',
    alphaScore: 60,
    riskScore: 10,
    buyVelocity: 60,
    momentum: 10,
    holders: 150,
    marketcap: 100000,
    liquidity: 30000,
    sustainabilityScore: 0.80,
    momentumScore: 0.80,
    exitPressure: 0.20,
    confidenceScore: 0.70,
    screeningCycles: 0,
    firstSeenAt: new Date(),
    lastUpdatedAt: new Date(),
    metrics: [
      {
        timestamp: new Date(Date.now() - 30000),
        marketcap: 90000,
        liquidity: 28000,
        holders: 140,
        buyCount: 15,
        sellCount: 5,
        volume: 12,
        sustainabilityScore: 0.80,
        momentumScore: 0.80,
        exitPressure: 0.20
      },
      {
        timestamp: new Date(Date.now() - 15000),
        marketcap: 95000,
        liquidity: 29000,
        holders: 145,
        buyCount: 18,
        sellCount: 5,
        volume: 14,
        sustainabilityScore: 0.80,
        momentumScore: 0.80,
        exitPressure: 0.20
      },
      {
        timestamp: new Date(),
        marketcap: 100000,
        liquidity: 30000,
        holders: 150,
        buyCount: 20,
        sellCount: 6,
        volume: 15,
        sustainabilityScore: 0.80,
        momentumScore: 0.80,
        exitPressure: 0.20
      }
    ]
  });
  await hqDummy.save();

  console.log('\n--- Running scoring on High Quality Candidate (should transition to Promising immediately) ---');
  await engine.calculateScore(hqMint);

  const tHqResult = await Token.findOne({ mint: hqMint });
  console.log(`HQ Token Status after first scoring: ${tHqResult?.status} (Expected: promising)`);
  console.log('HQ Token Rejection field (should be empty/undefined):', JSON.stringify(tHqResult?.lastRejection, null, 2));

  // --- Test Case 3: Promising token (should fail to promote to High Conviction) ---
  console.log('\nPromoting low quality dummy token to Promising manually to test promising -> high conviction rejections...');
  if (tCandidate) {
    tCandidate.status = 'promising';
    tCandidate.firstSeenAt = new Date();
    await tCandidate.save();
  }

  console.log('\n--- Running scoring on Promising token (should fail to promote to High Conviction) ---');
  await engine.calculateScore(mint);

  const tPromising = await Token.findOne({ mint });
  console.log('Promising rejection field in DB:', JSON.stringify(tPromising?.lastRejection, null, 2));

  const hcRejKeys = await redis.keys('pulse:metrics:rejections:promising_to_high_conviction:*');
  console.log('\nRedis rejection counters (promising):');
  for (const k of hcRejKeys) {
    const val = await redis.get(k);
    console.log(`  ${k} -> ${val}`);
  }

  // Verify near-misses
  const nearMissKeys = await redis.keys('pulse:metrics:rejections:near_miss:*');
  console.log('\nRedis Near Miss counters:');
  for (const k of nearMissKeys) {
    const val = await redis.get(k);
    console.log(`  ${k} -> ${val}`);
  }

  // Run the report
  console.log('\n--- Running MetricsCollector report to verify formatting ---');
  const snapshot = await MetricsCollector.getSnapshot();
  console.log('Metrics Snapshot Rejections section:', JSON.stringify(snapshot.rejections, null, 2));

  // Clean up DB
  console.log('\nCleaning up dummy tokens...');
  await Token.deleteOne({ mint });
  await Token.deleteOne({ mint: hqMint });
  console.log('Done.');

  await mongoose.disconnect();
  process.exit(0);
}

testRejectionInstrumentation().catch(async (err) => {
  console.error('Test failed:', err);
  await mongoose.disconnect();
  process.exit(1);
});
