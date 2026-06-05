import { QueueManager } from '../src/queue/QueueManager';

async function main() {
  const redis = QueueManager.getRedisConnection();
  if (!redis) {
    console.error('Could not get Redis connection');
    process.exit(1);
  }

  console.log('==============================================');
  console.log('      TRADE RECONSTRUCTION RPC TELEMETRY      ');
  console.log('==============================================');

  const providers = ['helius', 'alchemy', 'validationcloud', 'getblock'];

  for (const provider of providers) {
    const key = `pulse:metrics:recon:${provider}`;
    const stats = await redis.hgetall(key);
    
    console.log(`\n🔌 Provider: ${provider.toUpperCase()}`);
    console.log(`   Key: ${key}`);
    if (Object.keys(stats).length === 0) {
      console.log('   Stats: No data recorded yet.');
    } else {
      console.log(`   Successes:       ${stats.success || 0}`);
      console.log(`   Failures:        ${stats.failure || 0}`);
      console.log(`   Avg Latency:     ${stats.avg_latency || 'N/A'} ms`);
    }
  }

  console.log('\n==============================================');
  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
