import mongoose from 'mongoose';
import { getSystemConfig } from './src/models/SystemConfig';
import { config } from './src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');
  const sysConfig = await getSystemConfig();
  console.log('SystemConfig:', sysConfig);
  process.exit(0);
}

run().catch(console.error);
