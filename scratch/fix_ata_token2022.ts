import mongoose from 'mongoose';
import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import dotenv from 'dotenv';
dotenv.config();

const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');

const walletSchema = new mongoose.Schema({}, { strict: false });
const Wallet = mongoose.model('Wallet', walletSchema);
const projectSchema = new mongoose.Schema({}, { strict: false });
const Project = mongoose.model('Project', projectSchema);

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  const project = await Project.findOne({});
  if (!project || !(project as any).tokenAddress) {
    console.log('No project/tokenAddress found in DB');
    process.exit(1);
  }
  
  const mintStr = (project as any).tokenAddress;
  const mint = new PublicKey(mintStr);
  console.log('Mint:', mintStr);
  
  // Detect token program from chain
  const mintInfo = await rpc.getAccountInfo(mint);
  if (!mintInfo) {
    console.log('Mint account not found on chain!');
    process.exit(1);
  }
  const tokenProgramId = mintInfo.owner;
  console.log('Token Program ID from chain:', tokenProgramId.toBase58());
  
  const wallets = await Wallet.find({ type: 'sub' });
  console.log(`Found ${wallets.length} sub-wallets to fix`);
  
  const bulkOps = [];
  for (const w of wallets) {
    const addr = (w as any).address;
    if (!addr) continue;
    const correctAta = getAssociatedTokenAddressSync(mint, new PublicKey(addr), true, tokenProgramId).toBase58();
    const currentAta = (w as any).tokenAta;
    if (currentAta !== correctAta) {
      console.log(`Wallet ${addr}`);
      console.log(`  Old ATA: ${currentAta}`);
      console.log(`  New ATA: ${correctAta}`);
    }
    bulkOps.push({
      updateOne: {
        filter: { _id: (w as any)._id },
        update: { $set: { tokenAta: correctAta } }
      }
    });
  }
  
  if (bulkOps.length > 0) {
    await Wallet.bulkWrite(bulkOps as any);
    console.log(`\n✅ Updated ${bulkOps.length} wallet ATAs in DB`);
  }
  
  // Verify the fix
  const updated = await Wallet.find({ type: 'sub' });
  for (const w of updated) {
    const addr = (w as any).address;
    const ata = (w as any).tokenAta;
    const info = await rpc.getAccountInfo(new PublicKey(ata));
    if (info) {
      const amount = info.data.readBigUInt64LE(64);
      console.log(`Wallet ${addr}: ATA=${ata} Balance=${amount}`);
    } else {
      console.log(`Wallet ${addr}: ATA=${ata} → NULL on chain`);
    }
  }
  
  process.exit(0);
}
run().catch(e => { console.error(e); process.exit(1); });
