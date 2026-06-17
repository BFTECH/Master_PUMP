import mongoose from 'mongoose';
import Token from '../src/models/Token';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const deploymentTime = new Date('2026-06-04T20:46:47.000Z');
  
  // Find all tokens updated since deployment
  const recentTokens = await Token.find({
    lastUpdatedAt: { $gte: deploymentTime }
  }).sort({ lastUpdatedAt: -1 });

  console.log(`\nFound ${recentTokens.length} tokens updated since deployment (20:46:47 UTC):\n`);
  
  if (recentTokens.length === 0) {
    console.log('No tokens updated since deployment.');
    process.exit(0);
  }

  // Print top 20 by layer3FinalScore
  const sortedTokens = [...recentTokens].sort((a, b) => (b.layer3FinalScore || 0) - (a.layer3FinalScore || 0));
  
  console.log('--- TOP 20 RECENT TOKENS BY FINAL CONVICTION SCORE ---');
  for (const t of sortedTokens.slice(0, 20)) {
    console.log(
      `[${t.status}] ${t.symbol.padEnd(10)} (${t.mint.slice(0, 8)}) | ` +
      `M_Score: ${(t.layer1MomentumScore || 0).toFixed(3)} | ` +
      `R_Score: ${(t.layer2RiskScore || 0).toFixed(3)} | ` +
      `Final_Conviction: ${(t.layer3FinalScore || 0).toFixed(3)} (AlphaScore: ${t.alphaScore}) | ` +
      `Updated: ${t.lastUpdatedAt.toISOString()}`
    );
  }

  process.exit(0);
}

run().catch(console.error);
