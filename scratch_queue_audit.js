const { Queue } = require('bullmq');
const IORedis = require('ioredis');
require('dotenv').config();

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });

const QUEUE_NAMES = [
  'pulse-new-tokens',
  'pulse-token-trades',
  'pulse-account-trades',
  'pulse-risk-analysis',
  'pulse-alpha-scoring',
  'pulse-alerts'
];

async function run() {
  console.log("=========================================");
  console.log("BULLMQ QUEUES AUDIT");
  console.log("=========================================");
  
  for (const name of QUEUE_NAMES) {
    const queue = new Queue(name, { connection });
    const counts = await queue.getJobCounts();
    console.log(`Queue: ${name}`);
    console.log(`- waiting:   ${counts.waiting}`);
    console.log(`- active:    ${counts.active}`);
    console.log(`- completed: ${counts.completed}`);
    console.log(`- failed:    ${counts.failed}`);
    console.log(`- delayed:   ${counts.delayed}`);
    console.log(`- paused:    ${counts.paused}`);
    console.log("-----------------------------------------");
    await queue.close();
  }
  
  await connection.quit();
}

run().catch(console.error);
