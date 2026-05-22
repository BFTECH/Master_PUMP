import { Connection, PublicKey } from '@solana/web3.js';
import dotenv from 'dotenv';
dotenv.config();

async function run() {
  const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
  const pubkey = new PublicKey('4PqWwcfFoLuysC9u3jcrvRvYfrL2FQ4hb8y1CCtvcifZ');
  
  console.log(`Checking balance:`);
  const bal = await rpc.getBalance(pubkey);
  console.log(`Balance: ${bal} lamports (${bal / 1e9} SOL)`);

  console.log(`\nFetching signatures...`);
  const sigs = await rpc.getSignaturesForAddress(pubkey, { limit: 10 });
  console.log(`Found ${sigs.length} signatures:`);
  for (const s of sigs) {
    console.log(`Signature: ${s.signature}`);
    console.log(`  Slot: ${s.slot}`);
    console.log(`  Err: ${JSON.stringify(s.err)}`);
    console.log(`  Memo: ${s.memo}`);
    console.log(`  Time: ${s.blockTime ? new Date(s.blockTime * 1000).toISOString() : 'unknown'}`);
  }
}
run().catch(console.error);
