import mongoose from 'mongoose';
import Token from './models/Token';
import { AlphaScoreEngine } from './engines/alpha/AlphaScoreEngine';
import { config } from './shared/config';

async function run() {
  console.log('--- STARTING V3.6.2 ALPHA ENGINE VALIDATION ---');
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  // Find some tokens
  const tokens = await Token.find().sort({ lastUpdatedAt: -1 }).limit(5);
  if (tokens.length === 0) {
    console.log('No tokens found in DB.');
    process.exit(0);
  }

  console.log(`Found ${tokens.length} recent tokens to evaluate.\n`);

  const engine = new AlphaScoreEngine();

  for (const t of tokens) {
    console.log(`==================================================`);
    console.log(`TOKEN: ${t.symbol} (${t.name})`);
    console.log(`Mint: ${t.mint}`);
    console.log(`Age: ${((Date.now() - t.firstSeenAt.getTime()) / 1000).toFixed(1)}s`);
    console.log(`Current Risk Score: ${t.riskScore}%`);

    try {
      const score = await engine.calculateScore(t.mint);
      
      const updated = await Token.findOne({ mint: t.mint });
      if (updated) {
        console.log(`\n--- V3.6.2 Engine Output ---`);
        console.log(`Final Alpha Score:    ${updated.alphaScore}`);
        console.log(`Regime Confidence (R): ${updated.regimeConfidence?.toFixed(4)}`);
        console.log(`Market Score (S_mkt):  ${updated.marketScore}`);
        console.log(`Sniper Score (S_snp):  ${updated.sniperScore}`);
        console.log(`Risk Velocity:         ${updated.riskVelocity?.toFixed(6)}`);
        console.log(`Alpha Velocity:        ${updated.alphaVelocity?.toFixed(6)}`);
      } else {
        console.log(`Could not fetch updated token metrics.`);
      }
    } catch (err: any) {
      console.error(`Error scoring ${t.symbol}:`, err.message);
    }
    console.log(`==================================================\n`);
  }

  console.log('--- VALIDATION COMPLETE ---');
  process.exit(0);
}

run().catch(console.error);
