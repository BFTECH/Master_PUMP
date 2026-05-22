const { Connection, PublicKey, SystemProgram, Transaction, Keypair } = require('@solana/web3.js');
const bs58 = require('bs58');
const crypto = require('crypto');
const mongoose = require('mongoose');
mongoose.connect('mongodb://127.0.0.1:27017/master_pump');

const walletSchema = new mongoose.Schema({
  address: String, privateKey: String, type: String, label: String
});
const Wallet = mongoose.model('Wallet', walletSchema);

require('dotenv').config({ path: '/var/www/master_pump/.env' });
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'masterpump_secure_key_2026_xoxo';

function decrypt(text) {
  if (text.startsWith('ENC:')) return text.replace('ENC:', '');
  const textParts = text.split(':');
  const iv = Buffer.from(textParts.shift(), 'hex');
  const encryptedText = Buffer.from(textParts.join(':'), 'hex');
  const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(ENCRYPTION_KEY), iv);
  const decrypted = Buffer.concat([decipher.update(encryptedText), decipher.final()]);
  return decrypted.toString();
}

async function run() {
  const master = await Wallet.findOne({ type: 'master' });
  const pkHex = decrypt(master.privateKey);
  const kp = Keypair.fromSecretKey(bs58.decode(pkHex));
  
  const rpc = new Connection('https://api.mainnet-beta.solana.com');
  const bal = await rpc.getBalance(kp.publicKey);
  console.log('Master balance:', bal / 1e9, 'SOL');

  const nodes = await Wallet.find({ type: 'node' });
  const targetWallets = await Wallet.find({ type: 'sub' });
  
  const montoPorWallet = 0.0216;
  const assignedSubs = targetWallets.slice(0, 10);
  const totalNeeded = (montoPorWallet * 1.025 * assignedSubs.length) + (0.00005 * assignedSubs.length) + 0.002;
  const lamports = Math.floor(totalNeeded * 1e9);

  console.log('Sending Lamports:', lamports, '=', lamports/1e9, 'SOL');

  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: kp.publicKey,
      toPubkey: new PublicKey(nodes[0].address),
      lamports: lamports,
    })
  );
  tx.recentBlockhash = (await rpc.getLatestBlockhash()).blockhash;
  tx.feePayer = kp.publicKey;

  try {
    const sim = await rpc.simulateTransaction(tx, [kp]);
    console.log('Simulation result:', JSON.stringify(sim.value, null, 2));
  } catch (e) {
    console.log('Sim error:', e.message);
  }
  process.exit(0);
}
run();
