import mongoose from 'mongoose';
import { config } from '../src/shared/config';
import { analyticsCron } from '../src/workers/AnalyticsCron';

async function run() {
  console.log('=== STARTING SHADOW REPORT GENERATION ===');
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB:', config.mongoUri);
  
  await analyticsCron.generateShadowDashboard();
  console.log('Shadow dashboard generation completed.');
  
  await mongoose.disconnect();
  console.log('Disconnected from MongoDB.');
}

run().catch(err => {
  console.error('Error generating shadow report:', err);
  process.exit(1);
});
