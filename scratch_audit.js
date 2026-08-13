const mongoose = require('mongoose');

async function main() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  const handle = 'okmaya';
  const etherMonkHandle = 'ether_monk';
  
  const db = mongoose.connection.db;
  
  console.log('=== OKMAYA ===');
  const okId = await db.collection('fomoidentities').findOne({ handle });
  console.log('FomoIdentity:', JSON.stringify(okId, null, 2));
  
  const okWl = await db.collection('fomowatchlists').findOne({ handle });
  console.log('FomoWatchlist:', JSON.stringify(okWl, null, 2));
  
  if (okId && okId.wallet) {
    const okSw = await db.collection('smartwallets').findOne({ address: okId.wallet });
    console.log('SmartWallet:', JSON.stringify(okSw, null, 2));
  }
  
  console.log('\n=== ETHER_MONK ===');
  const emId = await db.collection('fomoidentities').findOne({ handle: etherMonkHandle });
  console.log('FomoIdentity:', JSON.stringify(emId, null, 2));
  
  const emWl = await db.collection('fomowatchlists').findOne({ handle: etherMonkHandle });
  console.log('FomoWatchlist:', JSON.stringify(emWl, null, 2));
  
  if (emId && emId.wallet) {
    const emSw = await db.collection('smartwallets').findOne({ address: emId.wallet });
    console.log('SmartWallet:', JSON.stringify(emSw, null, 2));
  }

  // Find dummy wallets count
  const dummyWallets = await db.collection('fomoidentities').find({ 
    wallet: { $exists: true, $ne: null },
    discoveredAt: { $gte: new Date('2026-08-11T00:00:00Z'), $lte: new Date('2026-08-12T00:00:00Z') }
  }).limit(5).toArray();
  
  console.log('\n=== RECENT IDENTITIES ===', dummyWallets.length);
  for (const dw of dummyWallets) {
      console.log(dw.handle, dw.wallet, dw.discoveredAt, dw.verificationSource);
  }

  mongoose.disconnect();
}
main().catch(console.error);
