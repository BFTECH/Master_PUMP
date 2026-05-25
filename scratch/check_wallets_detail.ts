import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config();

const walletSchema = new mongoose.Schema({
  address: String,
  type: String,
  label: String,
  tokenAta: String,
  lastKnownBalance: String,
  retired: Boolean
}, { strict: false });

const Wallet = mongoose.model('Wallet', walletSchema);

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  const wallets = await Wallet.find({});
  console.log(`Found ${wallets.length} wallets in total.`);
  for (const w of wallets) {
    console.log(JSON.stringify(w, null, 2));
  }
  process.exit(0);
}
run();
