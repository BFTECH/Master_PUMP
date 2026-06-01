import mongoose from 'mongoose';
import Alert from './src/models/Alert';
import { config } from './src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const totalAlerts = await Alert.countDocuments();
  console.log(`Total alerts in DB: ${totalAlerts}`);

  const last10 = await Alert.find().sort({ createdAt: -1 }).limit(10);
  console.log('\n--- LAST 10 ALERTS ---');
  for (const a of last10) {
    console.log(`[${a.alertType}] ${a.tokenMint} | Alpha: ${a.scoreSnapshot.alphaScore} | Sent: ${a.telegramSent} | Created: ${a.createdAt}`);
  }

  process.exit(0);
}

run().catch(console.error);
