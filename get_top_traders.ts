import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config();

async function run() {
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/master_pump');
  // Need to use the pluralized collection name. The model is SignalSourceModeConfig, so collection is probably signalsourcemodeconfigs
  const collection = mongoose.connection.collection('signalsourcemodeconfigs');
  const doc = await collection.findOne({ key: 'signal_source_mode' });
  console.log('Top Traders:', doc?.topTraders || []);
  process.exit(0);
}
run().catch(console.error);
