import mongoose from 'mongoose';
import Token from '../src/models/Token';
import { QueueManager } from '../src/queue/QueueManager';
import { config } from '../src/shared/config';

async function queryLiveStats() {
  console.log('Connecting to MongoDB...');
  await mongoose.connect(config.mongoUri);
  
  const redis = QueueManager.getRedisConnection();

  console.log('\n--- 1. ACTIVE TOKENS COUNT ---');
  const candidateCount = await Token.countDocuments({ status: 'candidate' });
  const promisingCount = await Token.countDocuments({ status: 'promising' });
  const highConvictionCount = await Token.countDocuments({ status: 'high_conviction_candidate' });
  const totalTokens = await Token.countDocuments();
  console.log(`Candidates: ${candidateCount}`);
  console.log(`Promising: ${promisingCount}`);
  console.log(`High Conviction Candidates: ${highConvictionCount}`);
  console.log(`Total Tokens in DB: ${totalTokens}`);

  console.log('\n--- 2. CANDIDATE TOKENS WITH REJECTIONS ---');
  const candWithRej = await Token.countDocuments({ status: 'candidate', 'lastRejection.stage': 'candidate_to_promising' });
  const promWithRej = await Token.countDocuments({ status: 'promising', 'lastRejection.stage': 'promising_to_high_conviction' });
  console.log(`Candidates with rejection logs: ${candWithRej}`);
  console.log(`Promising with rejection logs: ${promWithRej}`);

  if (candWithRej > 0) {
    console.log('\n--- 3. CANDIDATE REJECTION REASONS AGGREGATE (Opción B) ---');
    const aggResult = await Token.aggregate([
      {
        $match: {
          status: 'candidate',
          'lastRejection.stage': 'candidate_to_promising'
        }
      },
      {
        $group: {
          _id: '$lastRejection.primaryReason',
          count: { $sum: 1 }
        }
      },
      {
        $sort: { count: -1 }
      }
    ]);
    console.log(JSON.stringify(aggResult, null, 2));
  } else {
    console.log('\nNo candidate rejection documents recorded yet.');
  }

  if (promWithRej > 0) {
    console.log('\n--- 4. PROMISING REJECTION REASONS AGGREGATE ---');
    const aggResultProm = await Token.aggregate([
      {
        $match: {
          status: 'promising',
          'lastRejection.stage': 'promising_to_high_conviction'
        }
      },
      {
        $group: {
          _id: '$lastRejection.primaryReason',
          count: { $sum: 1 }
        }
      },
      {
        $sort: { count: -1 }
      }
    ]);
    console.log(JSON.stringify(aggResultProm, null, 2));
  }

  console.log('\n--- 5. SAMPLE TOKENS WITH REJECTIONS ---');
  const samples = await Token.find({ 'lastRejection.stage': { $exists: true } })
    .select('mint symbol status lastRejection')
    .sort({ 'lastRejection.timestamp': -1 })
    .limit(5);
  for (const s of samples) {
    console.log(`Mint: ${s.mint} | Sym: ${s.symbol} | Status: ${s.status}`);
    console.log(JSON.stringify(s.lastRejection, null, 2));
    console.log('-');
  }

  console.log('\n--- 6. GLOBAL REDIS REJECTION & NEAR-MISS METRICS (Opción A) ---');
  const keys = await redis.keys('pulse:metrics:rejections:*');
  if (keys.length > 0) {
    const list = [];
    for (const k of keys) {
      const val = await redis.get(k);
      list.push({ key: k, count: parseInt(val || '0', 10) });
    }
    list.sort((a, b) => b.count - a.count);
    console.log('Top Redis Rejection Counters:');
    for (const item of list) {
      console.log(`  ${item.key} -> ${item.count}`);
    }
  } else {
    console.log('No keys found in Redis for rejections.');
  }

  await mongoose.disconnect();
  process.exit(0);
}

queryLiveStats().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
