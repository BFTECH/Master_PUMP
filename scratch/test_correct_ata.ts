import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import dotenv from 'dotenv';
import { getTokenProgramId } from '../src/utils/tokenUtils';
dotenv.config();

const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const mint = new PublicKey('GGviy2sbCwpjwiV8vFE7Qp2U1TtjzvX3Um8LfsTkpump');

const wallets = [
  '8vaHPvRGMterBB93ANmewVNAjULY1zDpxLqi623jjfGa',
  '4PqWwcfFoLuysC9u3jcrvRvYfrL2FQ4hb8y1CCtvcifZ',
  'HtToSBiqJCT5XEtjqsUDsuK1GML4UyAonfVKpci35EfE'
];

async function run() {
  const tokenProgramId = await getTokenProgramId(rpc, mint);
  console.log('Token Program ID:', tokenProgramId.toBase58());
  
  for (const w of wallets) {
    const standardAta = getAssociatedTokenAddressSync(mint, new PublicKey(w), true, TOKEN_PROGRAM_ID).toBase58();
    const token2022Ata = getAssociatedTokenAddressSync(mint, new PublicKey(w), true, TOKEN_2022_PROGRAM_ID).toBase58();
    const resolvedAta = getAssociatedTokenAddressSync(mint, new PublicKey(w), true, tokenProgramId).toBase58();
    
    console.log(`Wallet ${w}:`);
    console.log(`  Standard ATA:   ${standardAta}`);
    console.log(`  Token-2022 ATA: ${token2022Ata}`);
    console.log(`  Resolved ATA:   ${resolvedAta}`);
    
    try {
      const info = await rpc.getAccountInfo(new PublicKey(resolvedAta));
      if (info) {
        const amount = info.data.readBigUInt64LE(64);
        console.log(`  Balance on Chain: ${amount.toString()}`);
      } else {
        console.log(`  Account info is NULL!`);
      }
    } catch (e: any) {
      console.log(`  Error: ${e.message}`);
    }
  }
}
run();
