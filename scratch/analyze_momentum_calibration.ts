import mongoose from 'mongoose';
import Token from '../src/models/Token';
import { config } from '../src/shared/config';

async function main() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  async function analyzeRange(since: Date, label: string) {
    console.log(`\n==================================================`);
    console.log(`📊 ANALYZING RANGE: ${label} (since ${since.toISOString()})`);
    console.log(`==================================================`);

    const tokens = await Token.find({
      firstSeenAt: { $gte: since },
      layer1MomentumScore: { $exists: true }
    }).select({ layer1MomentumScore: 1, symbol: 1, mint: 1, alphaScore: 1 }).lean();

    console.log(`Found ${tokens.length} tokens with momentum score.`);

    if (tokens.length === 0) {
      console.log('No tokens found in this range.');
      return;
    }

    const scores = tokens.map(t => t.layer1MomentumScore ?? 0).sort((a, b) => a - b);
    
    // Percentiles
    const min = scores[0];
    const p50 = scores[Math.floor(scores.length * 0.5)];
    const p90 = scores[Math.floor(scores.length * 0.90)];
    const p95 = scores[Math.floor(scores.length * 0.95)];
    const p99 = scores[Math.floor(scores.length * 0.99)];
    const max = scores[scores.length - 1];
    const mean = scores.reduce((s, v) => s + v, 0) / scores.length;

    console.log('\n📈 Momentum Score Percentiles:');
    console.log(`  - Mean: ${mean.toFixed(4)}`);
    console.log(`  - Min:  ${min.toFixed(4)}`);
    console.log(`  - P50:  ${p50.toFixed(4)}`);
    console.log(`  - P90:  ${p90.toFixed(4)}`);
    console.log(`  - P95:  ${p95.toFixed(4)}`);
    console.log(`  - P99:  ${p99.toFixed(4)}`);
    console.log(`  - Max:  ${max.toFixed(4)}`);

    // Counts above thresholds
    const countAbove30 = scores.filter(s => s > 0.30).length;
    const countAbove50 = scores.filter(s => s > 0.50).length;
    const countAbove65 = scores.filter(s => s > 0.65).length;
    const countAbove70 = scores.filter(s => s > 0.70).length;

    console.log('\n🔬 Threshold Breach Counts:');
    console.log(`  - Momentum > 0.30:  ${countAbove30} (${((countAbove30 / scores.length) * 100).toFixed(3)}%)`);
    console.log(`  - Momentum > 0.50:  ${countAbove50} (${((countAbove50 / scores.length) * 100).toFixed(3)}%)`);
    console.log(`  - Momentum > 0.65:  ${countAbove65} (${((countAbove65 / scores.length) * 100).toFixed(3)}%)`);
    console.log(`  - Momentum > 0.70:  ${countAbove70} (${((countAbove70 / scores.length) * 100).toFixed(3)}%)`);

    // Print top 5 highest momentum tokens
    const topTokens = [...tokens].sort((a, b) => (b.layer1MomentumScore ?? 0) - (a.layer1MomentumScore ?? 0)).slice(0, 5);
    console.log('\n🏆 Top 5 Highest Momentum Tokens:');
    topTokens.forEach((t, i) => {
      console.log(`  ${i+1}. ${t.symbol || 'N/A'} (${t.mint.slice(0, 8)}...) | Momentum: ${(t.layer1MomentumScore ?? 0).toFixed(4)} | AlphaScore: ${t.alphaScore ?? 0}`);
    });
  }

  await analyzeRange(oneDayAgo, 'LAST 24 HOURS');
  await analyzeRange(sevenDaysAgo, 'LAST 7 DAYS');

  process.exit(0);
}

main().catch(console.error);
