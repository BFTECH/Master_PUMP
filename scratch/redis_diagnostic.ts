import mongoose from 'mongoose';
import { QueueManager } from '../src/queue/QueueManager';
import { config } from '../src/shared/config';

async function main() {
  const redis = QueueManager.getRedisConnection();
  if (!redis) {
    console.error('Could not get Redis connection');
    process.exit(1);
  }

  console.log('=== REDIS DIAGNOSTICS ===');

  const regimeRaw = await redis.get('pulse:macro:regime');
  console.log('\n🔴 pulse:macro:regime:');
  console.log(regimeRaw ? JSON.stringify(JSON.parse(regimeRaw), null, 2) : 'N/A');

  const hcRankingRaw = await redis.get('pulse:throttle:hc:ranking');
  console.log('\n🏆 pulse:throttle:hc:ranking (High Conviction Throttling):');
  console.log(hcRankingRaw ? JSON.stringify(JSON.parse(hcRankingRaw), null, 2) : 'N/A');

  const eaRankingRaw = await redis.get('pulse:throttle:ea:ranking');
  console.log('\n🟢 pulse:throttle:ea:ranking (Early Alpha Throttling):');
  console.log(eaRankingRaw ? JSON.stringify(JSON.parse(eaRankingRaw), null, 2) : 'N/A');

  const providersHealthRaw = await redis.get('pulse:health:providers');
  console.log('\n🔌 pulse:health:providers:');
  console.log(providersHealthRaw ? JSON.stringify(JSON.parse(providersHealthRaw), null, 2) : 'N/A');

  const alertSentTodayCount = await redis.get(`pulse:metrics:alerts_sent_today:${new Date().toISOString().split('T')[0]}`);
  console.log(`\n📬 Alerts sent today metric in Redis: ${alertSentTodayCount}`);

  // Fetch some keys from redis
  const keys = await redis.keys('pulse:*');
  console.log('\n🔑 All active pulse keys count:', keys.length);
  console.log('Sample keys:', keys.slice(0, 15));

  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
