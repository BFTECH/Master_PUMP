import mongoose from 'mongoose';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';
import { config } from '../src/shared/config';

async function main() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // 1. Fetch tokens analyzed in the last 24h
  console.log('Fetching tokens processed in the last 24 hours...');
  const tokens = await Token.find({
    firstSeenAt: { $gte: oneDayAgo },
    layer1MomentumScore: { $exists: true }
  }).lean();

  console.log(`Found ${tokens.length} tokens to analyze.\n`);

  if (tokens.length === 0) {
    console.log('No tokens found. Exiting.');
    process.exit(0);
  }

  // 2. Fetch trade counts in the last 24h
  console.log('Aggregating trade counts by token...');
  const tradeCounts = await Trade.aggregate([
    { $match: { timestamp: { $gte: oneDayAgo } } },
    { $group: { _id: '$mint', count: { $sum: 1 } } }
  ]);
  const tradeCountMap = new Map(tradeCounts.map(tc => [tc._id, tc.count]));
  console.log(`Aggregated trade counts for ${tradeCountMap.size} distinct token mints.\n`);

  // Helper for percentiles
  function getPercentiles(arr: number[]) {
    if (arr.length === 0) return { min: 0, p50: 0, p90: 0, p95: 0, max: 0, mean: 0 };
    const sorted = [...arr].sort((a, b) => a - b);
    const sum = arr.reduce((s, v) => s + v, 0);
    const mean = sum / arr.length;
    const p50 = sorted[Math.floor(sorted.length * 0.5)];
    const p90 = sorted[Math.floor(sorted.length * 0.90)];
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    const max = sorted[sorted.length - 1];
    const min = sorted[0];
    return { min, p50, p90, p95, max, mean };
  }

  // 3. Extract metrics
  const l1Scores: number[] = [];
  const l2Scores: number[] = [];
  const l3Scores: number[] = [];
  const finalScores: number[] = []; // alphaScore (0-100)
  const tokenTradeCounts: number[] = [];

  let countExact075 = 0;
  let countUnder010 = 0;
  let countOver030 = 0;

  tokens.forEach(t => {
    const l1 = t.layer1MomentumScore ?? 0;
    const l2 = t.layer2RiskScore ?? 0;
    const l3 = t.layer3FinalScore ?? 0;
    const fs = t.alphaScore ?? 0;
    const tc = tradeCountMap.get(t.mint) || 0;

    l1Scores.push(l1);
    l2Scores.push(l2);
    l3Scores.push(l3);
    finalScores.push(fs);
    tokenTradeCounts.push(tc);

    // Check momentum patterns
    // Allow a small tolerance for floating point representations (e.g. 0.0749 to 0.0751)
    if (l1 >= 0.0745 && l1 <= 0.0755) {
      countExact075++;
    }
    if (l1 < 0.10) {
      countUnder010++;
    }
    if (l1 > 0.30) {
      countOver030++;
    }
  });

  // Calculate stats
  const l1Stats = getPercentiles(l1Scores);
  const l2Stats = getPercentiles(l2Scores);
  const l3Stats = getPercentiles(l3Scores);
  const fsStats = getPercentiles(finalScores);
  const tcStats = getPercentiles(tokenTradeCounts);

  console.log('==================================================');
  console.log('📊 OPERATIONAL METRICS SUMMARY (Last 24h Tokens)');
  console.log('==================================================');
  
  console.log('\n📈 Layer 1: Momentum Score Distribution (0.0 - 1.0):');
  console.log(`  - Mean: ${l1Stats.mean.toFixed(4)}`);
  console.log(`  - Min:  ${l1Stats.min.toFixed(4)}`);
  console.log(`  - P50:  ${l1Stats.p50.toFixed(4)}`);
  console.log(`  - P90:  ${l1Stats.p90.toFixed(4)}`);
  console.log(`  - P95:  ${l1Stats.p95.toFixed(4)}`);
  console.log(`  - Max:  ${l1Stats.max.toFixed(4)}`);

  console.log('\n📉 Layer 2: Risk Score Distribution (0.0 - 1.0):');
  console.log(`  - Mean: ${l2Stats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${l2Stats.p50.toFixed(4)}`);
  console.log(`  - P90:  ${l2Stats.p90.toFixed(4)}`);
  console.log(`  - P95:  ${l2Stats.p95.toFixed(4)}`);
  console.log(`  - Max:  ${l2Stats.max.toFixed(4)}`);

  console.log('\n🧠 Layer 3: Conviction / FinalScore01 Distribution (0.0 - 1.0):');
  console.log(`  - Mean: ${l3Stats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${l3Stats.p50.toFixed(4)}`);
  console.log(`  - P90:  ${l3Stats.p90.toFixed(4)}`);
  console.log(`  - P95:  ${l3Stats.p95.toFixed(4)}`);
  console.log(`  - Max:  ${l3Stats.max.toFixed(4)}`);

  console.log('\n🏆 Stored AlphaScore Distribution (0 - 100):');
  console.log(`  - Mean: ${fsStats.mean.toFixed(2)}`);
  console.log(`  - P50:  ${fsStats.p50}`);
  console.log(`  - P90:  ${fsStats.p90}`);
  console.log(`  - P95:  ${fsStats.p95}`);
  console.log(`  - Max:  ${fsStats.max}`);

  console.log('\n🔌 Solana Trades Read per Token:');
  console.log(`  - Mean: ${tcStats.mean.toFixed(2)} trades`);
  console.log(`  - P50:  ${tcStats.p50} trades`);
  console.log(`  - P90:  ${tcStats.p90} trades`);
  console.log(`  - P95:  ${tcStats.p95} trades`);
  console.log(`  - Max:  ${tcStats.max} trades`);

  console.log('\n🔬 Momentum Pattern Analysis:');
  const pctExact075 = (countExact075 / tokens.length) * 100;
  const pctUnder010 = (countUnder010 / tokens.length) * 100;
  const pctOver030 = (countOver030 / tokens.length) * 100;
  console.log(`  - Tokens with momentum exactly 0.075 (empty trades default): ${countExact075} (${pctExact075.toFixed(2)}%)`);
  console.log(`  - Tokens with momentum < 0.10:                            ${countUnder010} (${pctUnder010.toFixed(2)}%)`);
  console.log(`  - Tokens with momentum > 0.30:                            ${countOver030} (${pctOver030.toFixed(2)}%)`);

  // Print some samples of tokens with exact 0.075 momentum
  const sampleExact = tokens.filter(t => (t.layer1MomentumScore ?? 0) >= 0.0745 && (t.layer1MomentumScore ?? 0) <= 0.0755).slice(0, 5);
  if (sampleExact.length > 0) {
    console.log('\n🔎 Sample of tokens with exact 0.075 momentum:');
    sampleExact.forEach(s => {
      console.log(`  - ${s.symbol} (${s.mint})`);
    });
  }

  process.exit(0);
}

main().catch(console.error);
