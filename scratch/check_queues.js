const mongoose = require('mongoose');
const IORedis = require('ioredis');
const { Queue } = require('bullmq');

require('dotenv').config({ path: '/var/www/master_pump/.env' });

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';

async function run() {
  console.log('Connecting to MongoDB...');
  await mongoose.connect(MONGO_URI);
  console.log('MongoDB Connected.');

  const tokenCount = await mongoose.connection.db.collection('tokens').countDocuments();
  const tradeCount = await mongoose.connection.db.collection('trades').countDocuments();
  const scoredTokens = await mongoose.connection.db.collection('tokens').countDocuments({ alphaScore: { $gt: 0 } });
  
  console.log(`\n--- DATABASE STATS ---`);
  console.log(`Total Tokens: ${tokenCount}`);
  console.log(`Total Trades: ${tradeCount}`);
  console.log(`Scored Tokens (Alpha > 0): ${scoredTokens}`);

  console.log('\nConnecting to Redis...');
  const redis = new IORedis(REDIS_URL);
  
  const queues = [
    'pulse-new-tokens',
    'pulse-token-trades',
    'pulse-account-trades',
    'pulse-risk-analysis',
    'pulse-alpha-scoring',
    'pulse-alerts'
  ];

  console.log(`\n--- QUEUE JOB COUNTS ---`);
  for (const name of queues) {
    try {
      const q = new Queue(name, { connection: redis });
      const counts = await q.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
      console.log(`Queue [${name}]:`, counts);
      await q.close();
    } catch (e) {
      console.error(`Error checking queue ${name}:`, e.message);
    }
  }

  await redis.quit();
  await mongoose.disconnect();
  console.log('\nDone.');
}

run().catch(console.error);
