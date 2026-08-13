import mongoose from 'mongoose';
import { config } from './src/shared/config';
import FomoIdentity from './src/models/FomoIdentity';
import FomoWatchlist from './src/models/FomoWatchlist';
import SmartWallet from './src/models/SmartWallet';

async function main() {
  await mongoose.connect(config.mongodbUri || 'mongodb://127.0.0.1:27017/master_pump');
  
  const handle = 'okmaya';
  const etherMonkHandle = 'ether_monk';
  
  console.log('=== OKMAYA ===');
  const okId = await FomoIdentity.findOne({ handle }).lean();
  console.log('FomoIdentity:', JSON.stringify(okId, null, 2));
  
  const okWl = await FomoWatchlist.findOne({ handle }).lean();
  console.log('FomoWatchlist:', JSON.stringify(okWl, null, 2));
  
  if (okId?.wallet) {
    const okSw = await SmartWallet.findOne({ address: okId.wallet }).lean();
    console.log('SmartWallet:', JSON.stringify(okSw, null, 2));
  }
  
  console.log('\n=== ETHER_MONK ===');
  const emId = await FomoIdentity.findOne({ handle: etherMonkHandle }).lean();
  console.log('FomoIdentity:', JSON.stringify(emId, null, 2));
  
  const emWl = await FomoWatchlist.findOne({ handle: etherMonkHandle }).lean();
  console.log('FomoWatchlist:', JSON.stringify(emWl, null, 2));
  
  if (emId?.wallet) {
    const emSw = await SmartWallet.findOne({ address: emId.wallet }).lean();
    console.log('SmartWallet:', JSON.stringify(emSw, null, 2));
  }

  // Find dummy wallets count
  const dummyWallets = await FomoIdentity.find({ 
    wallet: { $exists: true, $ne: null },
    createdAt: { $gte: new Date('2026-08-11T00:00:00Z'), $lte: new Date('2026-08-12T00:00:00Z') } // rough check
  }).limit(5).lean();
  
  console.log('\n=== RECENT IDENTITIES ===', dummyWallets.length);
  for (const dw of dummyWallets) {
      console.log(dw.handle, dw.wallet, dw.discoveredAt, dw.verificationSource);
  }

  mongoose.disconnect();
}
main().catch(console.error);
