import mongoose from 'mongoose';
import SystemConfigModel from '../src/models/SystemConfig';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  const doc = await SystemConfigModel.findOne({ key: 'pulse_config' });
  console.log('System Config:', JSON.stringify(doc, null, 2));
  process.exit(0);
}
run().catch(console.error);
