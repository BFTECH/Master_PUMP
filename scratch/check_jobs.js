const IORedis = require('ioredis');
const { Queue } = require('bullmq');

require('dotenv').config({ path: '/var/www/master_pump/.env' });
const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';

async function run() {
  const redis = new IORedis(REDIS_URL);
  
  const q = new Queue('pulse-token-trades', { connection: redis });

  // Get the last 20 completed jobs to see their names/types
  const completed = await q.getCompleted(0, 20);
  console.log(`\n--- LAST ${completed.length} COMPLETED JOBS IN pulse-token-trades ---`);
  for (const job of completed) {
    console.log(`  [${job.name}] mint: ${job.data?.mint || 'N/A'} | pool: ${job.data?.pool || 'N/A'}`);
  }

  // Check failed jobs
  const failed = await q.getFailed(0, 20);
  console.log(`\n--- FAILED JOBS (last ${failed.length}) ---`);
  for (const job of failed) {
    console.log(`  [${job.name}] mint: ${job.data?.mint || 'N/A'} | error: ${job.failedReason}`);
  }

  // Also check pulse-risk-analysis for any completed/failed
  const riskQ = new Queue('pulse-risk-analysis', { connection: redis });
  const riskCompleted = await riskQ.getCompleted(0, 10);
  console.log(`\n--- LAST ${riskCompleted.length} COMPLETED JOBS IN pulse-risk-analysis ---`);
  for (const job of riskCompleted) {
    console.log(`  [${job.name}] mint: ${job.data?.mint || 'N/A'}`);
  }

  await q.close();
  await riskQ.close();
  await redis.quit();
}

run().catch(console.error);
