import mongoose from 'mongoose';
import { Connection, PublicKey } from '@solana/web3.js';
import dotenv from 'dotenv';
dotenv.config();

const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');

const walletSchema = new mongoose.Schema({}, { strict: false });
const Wallet = mongoose.model('Wallet', walletSchema);

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  const wallets = await Wallet.find({ type: 'sub' });
  console.log(`Found ${wallets.length} sub-wallets`);
  
  const ataKeys = wallets.map(w => new PublicKey((w as any).tokenAta));
  const accountsInfo = await rpc.getMultipleAccountsInfo(ataKeys);
  
  const bulkOps = [];
  for (let i = 0; i < wallets.length; i++) {
    const w = wallets[i];
    const info = accountsInfo[i];
    let balance = '0';
    if (info && info.data) {
      try {
        const amount = info.data.readBigUInt64LE(64);
        balance = amount.toString();
      } catch {}
    }
    console.log(`Wallet ${(w as any).address}: balance=${balance}`);
    bulkOps.push({
      updateOne: {
        filter: { _id: (w as any)._id },
        update: { $set: { lastKnownBalance: balance, lastKnownBalanceUpdatedAt: new Date() } }
      }
    });
  }
  
  if (bulkOps.length > 0) {
    await Wallet.bulkWrite(bulkOps as any);
    console.log(`\n✅ Updated ${bulkOps.length} wallet balances in DB`);
  }
  
  process.exit(0);
}
run().catch(e => { console.error(e); process.exit(1); });
