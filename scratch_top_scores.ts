import mongoose from 'mongoose';
import Token from './src/models/Token';
import { config } from './src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const topTokens = await Token.find({ alphaScore: { $gt: 0 } })
    .sort({ alphaScore: -1 })
    .limit(100)
    .select('symbol alphaScore riskScore buyVelocity holders');

  console.log('TOP 100 TOKENS POR ALPHA SCORE:');
  topTokens.forEach((t, i) => {
    console.log(`${i + 1}. ${t.symbol} - Alpha: ${t.alphaScore} | Risk: ${t.riskScore} | Buys: ${t.buyVelocity} | Holders: ${t.holders}`);
  });

  process.exit(0);
}

run().catch(console.error);
