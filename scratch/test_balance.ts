import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import dotenv from 'dotenv';
import { getTokenProgramId } from '../src/utils/tokenUtils';
dotenv.config();

const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const mint = new PublicKey('GGv1y2sbCapjw1V8vFF7Qp2U1TtjzvX3UmB1fsTkpump');

const wallets = [
  '8vaHPvRGMterBB93ANmewVNAjULY1zDpxLqi623jjfGa',
  '4PqWwcfFoLuysC9u3jcrvRvYfrL2FQ4hb8y1CCtvcifZ',
  'HtToSBiqJCT5XEtjqsUDsuK1GML4UyAonfVKpci35EfE'
];

async function run() {
  const tokenProgramId = await getTokenProgramId(rpc, mint);
  console.log('tokenProgramId:', tokenProgramId.toBase58());
  for (const w of wallets) {
    const computedAta = getAssociatedTokenAddressSync(mint, new PublicKey(w), true, tokenProgramId);
    console.log(`Wallet ${w}:`);
    console.log(`  Computed ATA: ${computedAta.toBase58()}`);
    const info = await rpc.getAccountInfo(computedAta);
    if (!info) {
      console.log(`  ATA Account info is NULL!`);
      continue;
    }
    console.log(`  ATA Owner: ${info.owner.toBase58()}`);
    console.log(`  ATA Data length: ${info.data.length}`);
    try {
      const amount = info.data.readBigUInt64LE(64);
      console.log(`  ATA Balance raw: ${amount}`);
    } catch (e: any) {
      console.log(`  Failed to parse data: ${e.message}`);
    }
  }
}
run();
