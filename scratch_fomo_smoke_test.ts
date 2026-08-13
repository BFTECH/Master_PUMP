import mongoose from 'mongoose';
import FomoBuyRecord from './src/models/FomoBuyRecord';

async function checkSmokeTest() {
  console.log('Connecting to MongoDB...');
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');

  const count = await FomoBuyRecord.countDocuments({ source: 'fomo_wallet_monitor' });
  console.log(`Total FomoBuyRecords (fomo_wallet_monitor): ${count}`);

  const uniqueWallets = await FomoBuyRecord.distinct('wallet', { source: 'fomo_wallet_monitor' });
  console.log(`Unique wallets that produced records: ${uniqueWallets.length}`);

  const last24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentCount = await FomoBuyRecord.countDocuments({ 
    source: 'fomo_wallet_monitor', 
    timestamp: { $gte: last24h } 
  });
  console.log(`Records in last 24h: ${recentCount}`);

  const lastRecord = await FomoBuyRecord.findOne({ source: 'fomo_wallet_monitor' }).sort({ timestamp: -1 });
  if (lastRecord) {
    console.log(`Last record timestamp: ${lastRecord.timestamp.toISOString()} (Wallet: ${lastRecord.wallet})`);
  }

  await mongoose.disconnect();
}

checkSmokeTest().catch(console.error);
