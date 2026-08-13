import { Connection, PublicKey } from '@solana/web3.js';
import * as dotenv from 'dotenv';
dotenv.config();

import mongoose from 'mongoose';
const connection = new Connection('https://api.mainnet-beta.solana.com'); // We can use public rpc or the one in env if available. 

async function checkWallets() {
  const dbWallets = await mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/masterpump').then(async () => {
    const FomoWatchlist = (await import('./src/models/FomoWatchlist')).default;
    return await FomoWatchlist.find({ enabled: true, wallet: { $exists: true, $ne: null } }).limit(20);
  });
  const wallets = dbWallets.map((w: any) => w.wallet);
  console.log(`Checking ${wallets.length} wallets...`);
  const sixHoursAgo = Math.floor(Date.now() / 1000) - (6 * 60 * 60);

  for (const w of wallets) {
    if(!w) continue;
    try {
      const sigs = await connection.getSignaturesForAddress(new PublicKey(w), { limit: 20 });
      let recentCount = 0;
      for (const sig of sigs) {
        if (sig.blockTime && sig.blockTime > sixHoursAgo) {
          recentCount++;
        }
      }
      console.log(`  -> ${recentCount} transactions in the last 6 hours (out of last 10)`);
      if (recentCount > 0) {
        console.log(`  -> Latest tx: ${new Date((sigs[0].blockTime || 0) * 1000).toISOString()} - ${sigs[0].signature}`);
      }
    } catch (err: any) {
      console.error(`  -> Error: ${err.message}`);
    }
  }
}

checkWallets().catch(console.error);
