import mongoose from 'mongoose';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';
import { config } from '../src/shared/config';

async function main() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);

  const tokens = await Token.find({
    firstSeenAt: { $gte: tenMinutesAgo }
  }).sort({ firstSeenAt: -1 }).lean();

  console.log(`\nTokens processed in the last 10 minutes: ${tokens.length}`);
  
  if (tokens.length === 0) {
    console.log('No new tokens processed. Exiting.');
    process.exit(0);
  }

  // Fetch trade counts for these tokens
  const mints = tokens.map(t => t.mint);
  const tradeCounts = await Trade.aggregate([
    { $match: { mint: { $in: mints } } },
    { $group: { _id: '$mint', count: { $sum: 1 } } }
  ]);
  const tradeCountMap = new Map(tradeCounts.map(tc => [tc._id, tc.count]));

  console.log('\n--- Recent Tokens Status ---');
  for (const t of tokens.slice(0, 15)) {
    const tradeCount = tradeCountMap.get(t.mint) || 0;
    console.log(`Token: ${t.symbol || 'N/A'} (${t.mint.slice(0, 8)}...)`);
    console.log(`  Status:             ${t.status}`);
    console.log(`  Trades Reconstructed: ${tradeCount}`);
    console.log(`  Momentum Score (L1):  ${t.layer1MomentumScore !== undefined ? t.layer1MomentumScore.toFixed(4) : 'N/A'}`);
    console.log(`  Alpha Score:        ${t.alphaScore ?? 'N/A'}`);
    console.log(`  Screening Cycles:   ${t.screeningCycles ?? 0}`);
    console.log(`  First Seen At:      ${t.firstSeenAt.toISOString()}`);
    console.log('');
  }

  process.exit(0);
}

main().catch(console.error);
