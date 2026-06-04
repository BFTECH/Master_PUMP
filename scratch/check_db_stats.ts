import { connectDB } from '../src/utils/db';
import Token from '../src/models/Token';

async function main() {
  await connectDB();

  // Query tokens updated in the last 10 minutes to focus on V3.5 calculations
  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
  const tokens = await Token.find({
    lastUpdatedAt: { $gte: tenMinutesAgo },
    alphaScore: { $exists: true }
  }).lean();

  console.log(`\n=== STORED ALPHA SCORE V3.5 EMPIRICAL STATS (${tokens.length} tokens evaluated in last 10m) ===\n`);

  if (tokens.length === 0) {
    console.log("No tokens evaluated in the last 10 minutes.");
    process.exit(0);
  }

  const scores = tokens.map(t => t.alphaScore || 0);
  scores.sort((a, b) => a - b);

  const mean = scores.reduce((s, v) => s + v, 0) / scores.length;
  const min = scores[0];
  const max = scores[scores.length - 1];
  const p10 = scores[Math.floor(scores.length * 0.1)];
  const p25 = scores[Math.floor(scores.length * 0.25)];
  const p50 = scores[Math.floor(scores.length * 0.5)];
  const p75 = scores[Math.floor(scores.length * 0.75)];
  const p90 = scores[Math.floor(scores.length * 0.9)];
  const p95 = scores[Math.floor(scores.length * 0.95)];

  console.log(`Mean: ${mean.toFixed(2)}`);
  console.log(`Min:  ${min}`);
  console.log(`P10:  ${p10}`);
  console.log(`P25:  ${p25}`);
  console.log(`P50:  ${p50}`);
  console.log(`P75:  ${p75}`);
  console.log(`P90:  ${p90}`);
  console.log(`P95:  ${p95}`);
  console.log(`Max:  ${max}`);

  console.log('\n=== SAMPLE TOKENS WITH HIGHEST SCORES ===');
  const topTokens = [...tokens].sort((a, b) => (b.alphaScore || 0) - (a.alphaScore || 0)).slice(0, 10);
  for (const t of topTokens) {
    console.log(`${t.symbol.padEnd(15)} | AlphaScore: ${t.alphaScore} | RiskScore: ${t.riskScore} | BuyVelocity: ${t.buyVelocity} | LastUpdated: ${t.lastUpdatedAt}`);
  }

  process.exit(0);
}

main().catch(err => {
  console.error("Error:", err);
  process.exit(1);
});
