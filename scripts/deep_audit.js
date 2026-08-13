const mongoose = require('mongoose');
const { Connection, PublicKey } = require('@solana/web3.js');
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

const delay = ms => new Promise(res => setTimeout(res, ms));

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  const conn = new Connection('https://stylish-necessary-yard.solana-mainnet.quiknode.pro/92b87bac72d9a4622bf90d37461da80d86f8e850/');

  const FomoIdentity = mongoose.connection.collection('fomoidentities');
  
  // 1. All wallets for ether_monk
  const monkIdentities = await FomoIdentity.find({ handle: 'ether_monk' }).toArray();
  console.log('=== ETHER_MONK WALLETS ===');
  for (const doc of monkIdentities) {
      console.log(`Wallet: ${doc.wallet}, Active: ${doc.isActive}, Added: ${doc.addedAt}`);
      const pubkey = new PublicKey(doc.wallet);
      const solBalance = await conn.getBalance(pubkey);
      console.log(`SOL Balance: ${solBalance / 1e9} SOL`);
      
      const tokenAccounts = await conn.getParsedTokenAccountsByOwner(pubkey, { programId: TOKEN_PROGRAM_ID });
      console.log(`Token Accounts: ${tokenAccounts.value.length}`);
      for (const ta of tokenAccounts.value) {
          const info = ta.account.data.parsed.info;
          if (info.tokenAmount.uiAmount > 0) {
              console.log(` - Mint: ${info.mint}, Amount: ${info.tokenAmount.uiAmount}`);
          }
      }
      
      const sigs = await conn.getSignaturesForAddress(pubkey, { limit: 5 });
      if (sigs.length > 0) {
          console.log(`Last Tx: ${new Date(sigs[0].blockTime * 1000).toISOString()} (${sigs[0].signature})`);
      } else {
          console.log(`Last Tx: NONE`);
      }
  }

  // 2. Audit all 183 wallets
  console.log('\n=== AUDITING ALL WALLETS ===');
  const allIdentities = await FomoIdentity.find({ isActive: true }).toArray();
  console.log(`Total active wallets in DB: ${allIdentities.length}`);
  
  let active24h = 0;
  let active48h = 0;
  let active7d = 0;
  let active30d = 0;
  let dormant = 0;
  let noHistory = 0;
  
  const now = Date.now();
  
  for (const doc of allIdentities) {
      try {
          const pubkey = new PublicKey(doc.wallet);
          const sigs = await conn.getSignaturesForAddress(pubkey, { limit: 1 });
          if (sigs.length === 0) {
              noHistory++;
          } else {
              const txTime = sigs[0].blockTime * 1000;
              const diff = now - txTime;
              if (diff < 24 * 60 * 60 * 1000) active24h++;
              else if (diff < 48 * 60 * 60 * 1000) active48h++;
              else if (diff < 7 * 24 * 60 * 60 * 1000) active7d++;
              else if (diff < 30 * 24 * 60 * 60 * 1000) active30d++;
              else dormant++;
          }
      } catch (e) {
          console.error(`Error on wallet ${doc.wallet}: ${e.message}`);
      }
      await delay(100); // 10 requests per sec
  }
  
  console.log(`Active <24h:      ${active24h}`);
  console.log(`Active <48h:      ${active48h}`);
  console.log(`Active <7d:       ${active7d}`);
  console.log(`Active <30d:      ${active30d}`);
  console.log(`Dormant >30d:     ${dormant}`);
  console.log(`No history:       ${noHistory}`);

  await mongoose.disconnect();
}

run().catch(console.error);
