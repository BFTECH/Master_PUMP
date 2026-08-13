const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  // 1. Get Top 5 Traders
  const FomoIdentity = mongoose.connection.collection('fomoidentities');
  const identities = await FomoIdentity.find({ isActive: true }).toArray();
  
  // Check the signal mode for top traders
  const SignalSourceModeConfig = mongoose.connection.collection('signalsourcemodeconfigs');
  const sourceState = await SignalSourceModeConfig.findOne({ key: 'signal_source_mode' });
  const topTraders = sourceState && sourceState.topTraders ? sourceState.topTraders : [];
  
  console.log("=== TOP TRADERS ===");
  console.log(topTraders);
  
  console.log("\n=== IDENTITIES OF TOP TRADERS ===");
  const topIdentities = identities.filter(i => topTraders.includes(i.handle.toLowerCase()) || topTraders.includes(i.handle));
  const topWallets = topIdentities.map(i => i.wallet);
  for (const t of topIdentities) {
     console.log(`- ${t.handle}: ${t.wallet} (Active: ${t.isActive}, Verified: ${t.verified})`);
  }
  
  // 2. Check FomoBuyRecord for these wallets in the last 24 hours
  const FomoBuyRecord = mongoose.connection.collection('fomobuyrecords');
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  
  console.log("\n=== BUY RECORDS LAST 24H ===");
  const totalBuys = await FomoBuyRecord.countDocuments({ detectedAt: { $gte: oneDayAgo } });
  console.log(`Total Buys (all wallets) last 24h: ${totalBuys}`);
  
  const topBuys = await FomoBuyRecord.countDocuments({ 
      wallet: { $in: topWallets },
      detectedAt: { $gte: oneDayAgo }
  });
  console.log(`Total Buys (top wallets) last 24h: ${topBuys}`);
  
  if (topBuys > 0) {
      const latestBuys = await FomoBuyRecord.find({ 
          wallet: { $in: topWallets },
          detectedAt: { $gte: oneDayAgo }
      }).sort({ detectedAt: -1 }).limit(5).toArray();
      
      console.log("\nLast 5 buys for top traders:");
      for (const b of latestBuys) {
          console.log(`- ${b.handle || b.wallet}: ${b.tokenMint} at ${b.detectedAt} (Source: ${b.source})`);
      }
  }

  // 3. Check Telegram signals (canonical alerts)
  const FomoConvergenceState = mongoose.connection.collection('fomoconvergencestates');
  const signals = await FomoConvergenceState.countDocuments();
  console.log(`\n=== ACTIVE CONVERGENCES ===`);
  console.log(`Active: ${signals}`);

  await mongoose.disconnect();
}

run().catch(console.error);
