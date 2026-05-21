import mongoose from 'mongoose';
import { Connection, PublicKey, SystemProgram, Transaction, Keypair, sendAndConfirmTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

import { decrypt } from './src/utils/crypto';

const walletSchema = new mongoose.Schema({
  address: String, privateKey: String, type: String, label: String
});
const Wallet = mongoose.model('Wallet', walletSchema);

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  const master: any = await Wallet.findOne({ type: 'master' });
  const nodes: any[] = await Wallet.find({ type: 'node' });
  
  if (nodes.length === 0) { console.log('No nodes found'); process.exit(0); }
  
  const node = nodes[0];
  const masterPub = new PublicKey(master.address);
  const nodePk = decrypt(node.privateKey);
  const nodeKp = Keypair.fromSecretKey(bs58.decode(nodePk));
  
  const rpc = new Connection('https://api.mainnet-beta.solana.com', 'confirmed');
  const bal = await rpc.getBalance(nodeKp.publicKey);
  console.log('Node address:', node.address);
  console.log('Node balance:', bal / 1e9, 'SOL');

  if (bal > 5000) {
    const lamports = bal - 5000;
    console.log('Sweeping', lamports / 1e9, 'SOL to', masterPub.toBase58());
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: nodeKp.publicKey, toPubkey: masterPub, lamports }));
    tx.recentBlockhash = (await rpc.getLatestBlockhash()).blockhash;
    tx.feePayer = nodeKp.publicKey;
    try {
      const sig = await sendAndConfirmTransaction(rpc, tx, [nodeKp], { commitment: 'confirmed' });
      console.log('Sweep successful! Signature:', sig);
    } catch(e: any) {
      console.log('Sweep failed:', e.message);
    }
  } else {
    console.log('Not enough balance to sweep');
  }
  process.exit(0);
}
run();
