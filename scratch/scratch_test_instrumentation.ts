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

  // Create a clean dummy token for candidate test
  const mint = 'TEST_MINT_' + Math.random().toString(36).substring(7);
  console.log(`Creating dummy token: ${mint}`);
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
  console.log('Candidate rejection field in DB:', JSON.stringify(tCandidate?.lastRejection, null, 2));

  // Verify candidate redis keys
  const rejKeys = await redis.keys('pulse:metrics:rejections:candidate_to_promising:*');
  console.log('\nRedis rejection counters (candidate):');
  for (const k of rejKeys) {
    const val = await redis.get(k);
    console.log(`  ${k} -> ${val}`);
  }

  // Update token to Promising state to test the next transition
  console.log('\nPromoting dummy token to Promising manually to test promising -> high conviction rejections...');
  if (tCandidate) {
    tCandidate.status = 'promising';
    // Ensure it doesn't trigger promising timeout right away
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
  // Call internal report method by invoking startReporting momentarily or calling directly
  // Since report is private, we can call getSnapshot and print its rejections section.
  const snapshot = await MetricsCollector.getSnapshot();
  console.log('Metrics Snapshot Rejections section:', JSON.stringify(snapshot.rejections, null, 2));

  // Clean up DB
  console.log('\nCleaning up dummy token...');
  await Token.deleteOne({ mint });
  console.log('Done.');

  await mongoose.disconnect();
  process.exit(0);
}

testRejectionInstrumentation().catch(async (err) => {
  console.error('Test failed:', err);
  await mongoose.disconnect();
  process.exit(1);
});
