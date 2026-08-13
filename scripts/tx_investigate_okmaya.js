const { Connection, PublicKey } = require('@solana/web3.js');
async function run() {
  const conn = new Connection('https://stylish-necessary-yard.solana-mainnet.quiknode.pro/92b87bac72d9a4622bf90d37461da80d86f8e850/');
  const pubkey = new PublicKey('DPvFPZgKrMpraaSA1RPDzQGgjPoAMdHdaDVyP3pFfNe9');
  
  console.log("Fetching signatures for DPvFPZgKrMpraaSA1RPDzQGgjPoAMdHdaDVyP3pFfNe9...");
  const sigs = await conn.getSignaturesForAddress(pubkey, { limit: 10 });
  
  if (sigs.length === 0) {
      console.log('No signatures found.');
      return;
  }
  
  for (const sig of sigs) {
      console.log(`\n--- Sig: ${sig.signature} ---`);
      console.log(`Time: ${new Date(sig.blockTime * 1000).toISOString()}`);
  }
}
run().catch(console.error);
