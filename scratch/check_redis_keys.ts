import { QueueManager } from '../src/queue/QueueManager';

async function main() {
  const redis = QueueManager.getRedisConnection();
  const keys = [
    'pulse:entropy:stats:buyVelocity',
    'pulse:entropy:stats:orderImbalance',
    'pulse:entropy:stats:holderEntropy',
    'pulse:entropy:stats:momentum'
  ];

  console.log("=== ENTROPY STATS IN REDIS ===");
  for (const k of keys) {
    const val = await redis.get(k);
    console.log(`${k}:`, val);
  }
  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
