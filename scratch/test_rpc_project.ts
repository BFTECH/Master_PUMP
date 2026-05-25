import mongoose from 'mongoose';
import { Connection, PublicKey } from '@solana/web3.js';
import dotenv from 'dotenv';
dotenv.config();

const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const panicRpc = new Connection(process.env.HELIUS_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');

const projectSchema = new mongoose.Schema({}, { strict: false });
const Project = mongoose.model('Project', projectSchema);

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  const project = await Project.findOne({});
  console.log('Project in DB:', JSON.stringify(project, null, 2));

  if (project && (project as any).tokenAddress) {
    const mintStr = (project as any).tokenAddress;
    const mint = new PublicKey(mintStr);
    console.log('Checking with SOLANA_RPC_URL...');
    try {
      const info = await rpc.getAccountInfo(mint);
      console.log('  SOLANA_RPC_URL result owner:', info?.owner.toBase58());
    } catch (e: any) {
      console.log('  SOLANA_RPC_URL error:', e.message);
    }

    console.log('Checking with HELIUS_RPC_URL...');
    try {
      const info = await panicRpc.getAccountInfo(mint);
      console.log('  HELIUS_RPC_URL result owner:', info?.owner.toBase58());
    } catch (e: any) {
      console.log('  HELIUS_RPC_URL error:', e.message);
    }
  }

  process.exit(0);
}
run();
