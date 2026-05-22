import { Connection } from '@solana/web3.js';
import dotenv from 'dotenv';
dotenv.config();

async function run() {
  const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
  const sig = '3u188SiABm18nzyUgTWs9uTmk3UdRkaTuaXkyTdAafjDzW1YNNebPDwWCAzRHfQ3g2mXjMLr9ZTn6EP8Cbmtgmzf';
  
  console.log(`Fetching transaction details...`);
  const tx = await rpc.getTransaction(sig, { maxSupportedTransactionVersion: 0 });
  if (!tx) {
    console.log(`Transaction not found`);
    return;
  }
  console.log(`Meta:`, JSON.stringify(tx.meta, null, 2));
  console.log(`Transaction:`, JSON.stringify(tx.transaction, null, 2));
}
run().catch(console.error);
