import mongoose from 'mongoose';
import * as dotenv from 'dotenv';
import FomoWatchlist from './src/models/FomoWatchlist';

dotenv.config();

mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/masterpump').then(async () => {
  const wallets = await FomoWatchlist.find({ enabled: true, wallet: { $exists: true, $ne: null } }).limit(5);
  wallets.forEach(w => console.log(w.wallet));
  process.exit(0);
});
