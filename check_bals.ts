import mongoose from 'mongoose';
import { Connection, PublicKey } from '@solana/web3.js';
import dotenv from 'dotenv';
dotenv.config();

const walletSchema = new mongoose.Schema({
  address: String, privateKey: String, type: String, label: String
});
const Wallet = mongoose.model('Wallet', walletSchema);

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  const subs = await Wallet.find({ type: 'sub' });
  const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
  for (const s of subs) {
    if (!s.address) continue;
    const bal = await rpc.getBalance(new PublicKey(s.address));
    console.log(`Subwallet ${s.address}: ${bal / 1e9} SOL`);
  }
  process.exit(0);
}
run();
