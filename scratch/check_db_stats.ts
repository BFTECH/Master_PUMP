import mongoose from 'mongoose';
import Token from '../src/models/Token';
import Alert from '../src/models/Alert';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const totalTokens = await Token.countDocuments();
  console.log(`Total tokens in DB: ${totalTokens}`);

  const countsByStatus = await Token.aggregate([
    { $group: { _id: '$status', count: { $sum: 1 } } }
  ]);
  console.log('\n--- TOKENS BY STATUS ---');
  countsByStatus.forEach(c => {
    console.log(`  ${c._id}: ${c.count}`);
  });

  const last5Tokens = await Token.find().sort({ firstSeenAt: -1 }).limit(5);
  console.log('\n--- LAST 5 TOKENS ADDED ---');
  for (const t of last5Tokens) {
    console.log(`[${t.status}] ${t.symbol} (${t.mint}) | Score: ${t.alphaScore} | Seen: ${t.firstSeenAt}`);
  }

  const last5Alerts = await Alert.find().sort({ createdAt: -1 }).limit(5);
  console.log('\n--- LAST 5 ALERTS ---');
  for (const a of last5Alerts) {
    console.log(`[${a.alertType}] ${a.tokenMint} | Alpha: ${a.scoreSnapshot?.alphaScore} | Sent: ${a.telegramSent} | Created: ${a.createdAt}`);
  }

  process.exit(0);
}
run().catch(console.error);
