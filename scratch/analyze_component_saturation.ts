import mongoose from 'mongoose';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';
import { QueueManager } from '../src/queue/QueueManager';
import { config } from '../src/shared/config';

async function main() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const redis = QueueManager.getRedisConnection();
  if (!redis) {
    console.error('Could not connect to Redis');
    process.exit(1);
  }

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  console.log(`Fetching candidate tokens evaluated in the last 24h...`);
  
  const tokens = await Token.find({
    firstSeenAt: { $gte: since },
    layer1MomentumScore: { $exists: true, $gt: 0 }
  }).select({ mint: 1, symbol: 1, buyVelocity: 1, momentum: 1, lastUpdatedAt: 1 }).lean();

  console.log(`Found ${tokens.length} tokens for analysis.`);

  if (tokens.length === 0) {
    console.log('No tokens to analyze.');
    process.exit(0);
  }

  const relVolValues: number[] = [];
  const tradingSpeedValues: number[] = [];
  const priceAccelValues: number[] = [];
  const liqInflowValues: number[] = [];
  const walletBurstValues: number[] = [];

  const sampleSize = Math.min(tokens.length, 1000);
  console.log(`Analyzing a sample of ${sampleSize} tokens using historical evaluation windows...`);

  for (let i = 0; i < sampleSize; i++) {
    const token = tokens[i];
    const trades = await Trade.find({ mint: token.mint }).lean();
    
    // Evaluation time is when the token score was last calculated
    const evalTime = token.lastUpdatedAt ? new Date(token.lastUpdatedAt) : new Date();

    // 1. Relative Volume
    let relativeVolume = 0;
    try {
      const recentTrades = trades.filter(
        t => evalTime.getTime() - t.timestamp.getTime() >= 0 && evalTime.getTime() - t.timestamp.getTime() <= 5 * 60 * 1000
      );
      const currentVol = recentTrades.reduce((s, t) => s + (t.amountSol || 0), 0);
      const key = `pulse:entropy:stats:vol_${token.mint}`;
      const dataStr = await redis.get(key);
      let count = 0, mean = 0, m2 = 0;
      if (dataStr) {
        const parsed = JSON.parse(dataStr);
        count = parsed.count || 0;
        mean = parsed.mean || 0;
        m2 = parsed.m2 || 0;
      }
      const variance = count > 1 ? m2 / count : 0;
      const stdDev = Math.sqrt(variance);
      const epsilon = 0.01;
      const rawSurprise = count < 10 ? 0 : Math.abs(currentVol - mean) / (stdDev + epsilon);
      relativeVolume = Math.min(1.0, rawSurprise / 4.0);
    } catch {
      relativeVolume = 0;
    }

    // 2. Trading Speed
    const tradingSpeed = Math.min(
      1.0,
      Math.log(1 + (token.buyVelocity || 0)) / Math.log(1 + 50)
    );

    // 3. Price Acceleration
    const rawMomentum = token.momentum || 0;
    const priceAcceleration = Math.max(0, Math.min(1.0, Math.tanh(0.3 * rawMomentum)));

    // 4. Liquidity Inflow
    const recentTrades5m = trades.filter(
      t => evalTime.getTime() - t.timestamp.getTime() >= 0 && evalTime.getTime() - t.timestamp.getTime() <= 5 * 60 * 1000
    );
    let buyVolSol = 0;
    let sellVolSol = 0;
    for (const t of recentTrades5m) {
      if (t.side === 'buy') buyVolSol += (t.amountSol || 0);
      else sellVolSol += (t.amountSol || 0);
    }
    const totalVol = buyVolSol + sellVolSol;
    const buyPressure = totalVol > 0 ? buyVolSol / totalVol : 0.5;
    const liquidityInflow = buyPressure;

    // 5. Wallet Activity Burst
    const uniqueBuyers = new Set(
      trades.filter(t => t.side === 'buy').map(t => t.wallet)
    ).size;
    const walletBurst = Math.min(
      1.0,
      Math.log(1 + uniqueBuyers) / Math.log(1 + 80)
    );

    relVolValues.push(relativeVolume);
    tradingSpeedValues.push(tradingSpeed);
    priceAccelValues.push(priceAcceleration);
    liqInflowValues.push(liquidityInflow);
    walletBurstValues.push(walletBurst);
  }

  function getStats(arr: number[]) {
    const sorted = [...arr].sort((a, b) => a - b);
    const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
    const p50 = sorted[Math.floor(sorted.length * 0.5)];
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    const max = sorted[sorted.length - 1];
    return { mean, p50, p95, max };
  }

  const relVolStats = getStats(relVolValues);
  const tradingSpeedStats = getStats(tradingSpeedValues);
  const priceAccelStats = getStats(priceAccelValues);
  const liqInflowStats = getStats(liqInflowValues);
  const walletBurstStats = getStats(walletBurstValues);

  console.log('\n==================================================');
  console.log('📊 MOMENTUM COMPONENTS SATURATION ANALYSIS (CORRECTED)');
  console.log('==================================================');

  console.log('\n🔊 relativeVolume (Weight: 30%):');
  console.log(`  - Mean: ${relVolStats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${relVolStats.p50.toFixed(4)}`);
  console.log(`  - P95:  ${relVolStats.p95.toFixed(4)}`);
  console.log(`  - Max:  ${relVolStats.max.toFixed(4)}`);

  console.log('\n⚡ tradingSpeed (Weight: 25%):');
  console.log(`  - Mean: ${tradingSpeedStats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${tradingSpeedStats.p50.toFixed(4)}`);
  console.log(`  - P95:  ${tradingSpeedStats.p95.toFixed(4)}`);
  console.log(`  - Max:  ${tradingSpeedStats.max.toFixed(4)}`);

  console.log('\n🚀 priceAcceleration (Weight: 20%):');
  console.log(`  - Mean: ${priceAccelStats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${priceAccelStats.p50.toFixed(4)}`);
  console.log(`  - P95:  ${priceAccelStats.p95.toFixed(4)}`);
  console.log(`  - Max:  ${priceAccelStats.max.toFixed(4)}`);

  console.log('\n💧 liquidityInflow (Weight: 15%):');
  console.log(`  - Mean: ${liqInflowStats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${liqInflowStats.p50.toFixed(4)}`);
  console.log(`  - P95:  ${liqInflowStats.p95.toFixed(4)}`);
  console.log(`  - Max:  ${liqInflowStats.max.toFixed(4)}`);

  console.log('\n🔎 Sample of values to verify:');
  console.log(`  - relVol[0]: ${relVolValues[0]?.toFixed(4)}`);
  console.log(`  - liqInflow[0]: ${liqInflowValues[0]?.toFixed(4)}`);

  console.log('\n👥 walletBurst (Weight: 10%):');
  console.log(`  - Mean: ${walletBurstStats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${walletBurstStats.p50.toFixed(4)}`);
  console.log(`  - P95:  ${walletBurstStats.p95.toFixed(4)}`);
  console.log(`  - Max:  ${walletBurstStats.max.toFixed(4)}`);

  process.exit(0);
}

main().catch(console.error);
