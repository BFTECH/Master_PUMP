import mongoose from 'mongoose';
import { config } from './src/shared/config';
import FomoIdentity from './src/models/FomoIdentity';

async function main() {
  await mongoose.connect(config.mongodbUri || 'mongodb://127.0.0.1:27017/master_pump');
  const okmaya = await FomoIdentity.findOne({ handle: 'okmaya' }).lean();
  console.log('Okmaya:', JSON.stringify(okmaya, null, 2));
  
  const etherMonk = await FomoIdentity.findOne({ handle: 'ether_monk' }).lean();
  console.log('ether_monk:', JSON.stringify(etherMonk, null, 2));
  
  mongoose.disconnect();
}
main().catch(console.error);
