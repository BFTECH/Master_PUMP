import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import { HealthMonitor } from '../src/shared/HealthMonitor';

async function run() {
  console.log('Connecting to database...');
  await connectDB();
  console.log('Connected.');
  try {
    console.log('Running persistHealth()...');
    // Access private method using bracket notation
    await (HealthMonitor as any).persistHealth();
    console.log('persistHealth() completed successfully!');
  } catch (err: any) {
    console.error('Error stack:', err.stack || err);
  } finally {
    await mongoose.disconnect();
    console.log('Disconnected.');
  }
}

run();
