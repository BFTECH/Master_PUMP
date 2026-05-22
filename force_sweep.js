const { Connection, PublicKey, SystemProgram, Transaction, Keypair, sendAndConfirmTransaction } = require('@solana/web3.js');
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
  if (text.startsWith('enc:')) text = text.replace('enc:', '');
  const textParts = text.split(':');
  const iv = Buffer.from(textParts[0], 'hex');
  const encryptedText = Buffer.from(textParts[1], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(ENCRYPTION_KEY), iv);
  const decrypted = Buffer.concat([decipher.update(encryptedText), decipher.final()]);
  return decrypted.toString();
}

async function run() {
  const master = await Wallet.findOne({ type: 'master' });
  const nodes = await Wallet.find({ type: 'node' });
  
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
    } catch(e) {
      console.log('Sweep failed:', e.message);
    }
  } else {
    console.log('Not enough balance to sweep');
  }
  process.exit(0);
}
run();
