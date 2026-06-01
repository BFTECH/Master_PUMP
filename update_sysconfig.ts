import mongoose from 'mongoose';
import { getSystemConfig } from './src/models/SystemConfig';
import { config } from './src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');
  const sysConfig = await getSystemConfig();
  
  sysConfig.minAlphaScoreForAlert = 40;
  sysConfig.riskGamma = 2.0;
  sysConfig.rugScoreHardKill = 90;
  // If we need a secondary channel, we can set it up here or just use the DB
  await sysConfig.save();
  console.log('Updated SystemConfig:', sysConfig);
  process.exit(0);
}

run().catch(console.error);
