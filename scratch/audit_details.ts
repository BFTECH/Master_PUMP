import mongoose from 'mongoose';
import Token from '../src/models/Token';
import { config } from '../src/shared/config';
import { ScoreWeightsManager } from '../src/engines/alpha/ScoreWeights';
import { getSystemConfig } from '../src/models/SystemConfig';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const sysConfig = await getSystemConfig();
  const weights = await ScoreWeightsManager.getWeights();

  console.log('System Config loaded.');
  console.log('Weights:', weights);

  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentTokens = await Token.find({
    lastUpdatedAt: { $gte: cutoff },
    alphaScore: { $gt: 0 }
  })
  .sort({ alphaScore: -1 })
  .limit(10);

  console.log(`\nFound ${recentTokens.length} tokens updated in the last 24h with Alpha > 0:`);
  
  for (const t of recentTokens) {
    const ageMs = Date.now() - t.firstSeenAt.getTime();
    console.log(`\n--------------------------------------------`);
    console.log(`Token: ${t.symbol} (${t.mint})`);
    console.log(`Alpha Score: ${t.alphaScore} | Risk Score: ${t.riskScore}%`);
    console.log(`Age: ${(ageMs / 1000 / 60).toFixed(2)} minutes`);
    console.log(`Buy Velocity: ${t.buyVelocity}`);
    console.log(`Holders: ${t.holders}`);
    console.log(`Marketcap: $${t.marketcap} | Liquidity: $${t.liquidity}`);
    console.log(`Metrics Snapshots Count: ${t.metrics ? t.metrics.length : 0}`);

    // If there is breakdown, print it
    if (t.riskBreakdown) {
      console.log(`Risk Breakdown:`, t.riskBreakdown);
    }
  }

  process.exit(0);
}

run().catch(console.error);
