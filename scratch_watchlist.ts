import mongoose from 'mongoose';
import { config } from './src/shared/config';
import FomoWatchlist from './src/models/FomoWatchlist';

async function main() {
  await mongoose.connect(config.mongodbUri || 'mongodb://127.0.0.1:27017/master_pump');
  const okmaya = await FomoWatchlist.findOne({ handle: 'okmaya' }).lean();
  console.log('Okmaya Watchlist:', JSON.stringify(okmaya, null, 2));
  
  const etherMonk = await FomoWatchlist.findOne({ handle: 'ether_monk' }).lean();
  console.log('ether_monk Watchlist:', JSON.stringify(etherMonk, null, 2));
  
  mongoose.disconnect();
}
main().catch(console.error);
