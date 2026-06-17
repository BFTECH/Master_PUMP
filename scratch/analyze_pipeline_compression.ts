import mongoose from 'mongoose';
import Token from '../src/models/Token';
import { config } from '../src/shared/config';

async function main() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // 1. Fetch all tokens evaluated in the last 24h with Layer 1 scores
  const tokens = await Token.find({
    lastUpdatedAt: { $gte: oneDayAgo },
    layer1MomentumScore: { $exists: true }
  }).lean();

  console.log(`Found ${tokens.length} tokens evaluated in the last 24 hours.\n`);

  if (tokens.length === 0) {
    console.log('No tokens to analyze.');
    process.exit(0);
  }

  // 2. Compute stats for layer2RiskScore and layer3FinalScore
  const getPercentiles = (arr: number[]) => {
    if (arr.length === 0) return { p50: 0, p90: 0, p95: 0, p99: 0, max: 0, mean: 0 };
    const sorted = [...arr].sort((a, b) => a - b);
    const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
    return {
      p50: sorted[Math.floor(sorted.length * 0.5)],
      p90: sorted[Math.floor(sorted.length * 0.90)],
      p95: sorted[Math.floor(sorted.length * 0.95)],
      p99: sorted[Math.floor(sorted.length * 0.99)],
      max: sorted[sorted.length - 1],
      mean
    };
  };

  const riskScores = tokens.map(t => t.layer2RiskScore ?? 0);
  const finalScores = tokens.map(t => t.layer3FinalScore ?? 0);

  const riskStats = getPercentiles(riskScores);
  const finalStats = getPercentiles(finalScores);

  console.log('==================================================');
  console.log('📊 PIPELINE SCORE DISTRIBUTIONS');
  console.log('==================================================');
  console.log('\n🛡️ Layer 2 Risk Score (Capa 2):');
  console.log(`  - Mean: ${riskStats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${riskStats.p50.toFixed(4)}`);
  console.log(`  - P90:  ${riskStats.p90.toFixed(4)}`);
  console.log(`  - P95:  ${riskStats.p95.toFixed(4)}`);
  console.log(`  - P99:  ${riskStats.p99.toFixed(4)}`);
  console.log(`  - Max:  ${riskStats.max.toFixed(4)}`);

  const countRiskAbove50 = riskScores.filter(s => s > 0.50).length;
  const countRiskAbove60 = riskScores.filter(s => s > 0.60).length;
  console.log(`  - Risk > 0.50: ${countRiskAbove50} (${((countRiskAbove50 / tokens.length) * 100).toFixed(2)}%)`);
  console.log(`  - Risk > 0.60: ${countRiskAbove60} (${((countRiskAbove60 / tokens.length) * 100).toFixed(2)}%) (Forced HC lock)`);

  console.log('\n🏆 Layer 3 Final Score (Capa 3 - Conviction):');
  console.log(`  - Mean: ${finalStats.mean.toFixed(4)}`);
  console.log(`  - P50:  ${finalStats.p50.toFixed(4)}`);
  console.log(`  - P90:  ${finalStats.p90.toFixed(4)}`);
  console.log(`  - P95:  ${finalStats.p95.toFixed(4)}`);
  console.log(`  - P99:  ${finalStats.p99.toFixed(4)}`);
  console.log(`  - Max:  ${finalStats.max.toFixed(4)}`);

  const countFinalAbove35 = finalScores.filter(s => s > 0.35).length;
  const countFinalAbove45 = finalScores.filter(s => s > 0.45).length;
  const countFinalAbove55 = finalScores.filter(s => s > 0.55).length;
  console.log(`  - Final > 0.35: ${countFinalAbove35} (${((countFinalAbove35 / tokens.length) * 100).toFixed(2)}%)`);
  console.log(`  - Final > 0.45: ${countFinalAbove45} (${((countFinalAbove45 / tokens.length) * 100).toFixed(2)}%)`);
  console.log(`  - Final > 0.55: ${countFinalAbove55} (${((countFinalAbove55 / tokens.length) * 100).toFixed(2)}%)`);

  // 3. Top 50 by layer1MomentumScore
  console.log('\n==================================================');
  console.log('🏆 TOP 50 TOKENS BY MOMENTUM SCORE');
  console.log('==================================================');
  const topMomentum = [...tokens]
    .sort((a, b) => (b.layer1MomentumScore ?? 0) - (a.layer1MomentumScore ?? 0))
    .slice(0, 50);

  topMomentum.forEach((t, i) => {
    const lr = t.lastRejection;
    const rejStr = lr 
      ? `${lr.stage}:${lr.primaryReason} (Val: ${lr.value.toFixed(3)}/Thresh: ${lr.threshold.toFixed(3)})`
      : 'None';
    console.log(
      `${(i + 1).toString().padStart(2)}. ${t.symbol.padEnd(10)} (${t.mint.slice(0, 8)}...) | ` +
      `L1 Mom: ${(t.layer1MomentumScore ?? 0).toFixed(4)} | ` +
      `L2 Risk: ${(t.layer2RiskScore ?? 0).toFixed(4)} | ` +
      `L3 Final: ${(t.layer3FinalScore ?? 0).toFixed(4)} | ` +
      `Rej: ${rejStr}`
    );
  });

  // 4. Top 50 by layer3FinalScore
  console.log('\n==================================================');
  console.log('🏆 TOP 50 TOKENS BY FINAL CONVICTION SCORE (L3)');
  console.log('==================================================');
  const topFinal = [...tokens]
    .sort((a, b) => (b.layer3FinalScore ?? 0) - (a.layer3FinalScore ?? 0))
    .slice(0, 50);

  topFinal.forEach((t, i) => {
    const lr = t.lastRejection;
    const rejStr = lr 
      ? `${lr.stage}:${lr.primaryReason} (Val: ${lr.value.toFixed(3)}/Thresh: ${lr.threshold.toFixed(3)})`
      : 'None';
    console.log(
      `${(i + 1).toString().padStart(2)}. ${t.symbol.padEnd(10)} (${t.mint.slice(0, 8)}...) | ` +
      `L3 Final: ${(t.layer3FinalScore ?? 0).toFixed(4)} | ` +
      `L1 Mom: ${(t.layer1MomentumScore ?? 0).toFixed(4)} | ` +
      `L2 Risk: ${(t.layer2RiskScore ?? 0).toFixed(4)} | ` +
      `Rej: ${rejStr}`
    );
  });

  process.exit(0);
}

main().catch(console.error);
