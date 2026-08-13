const { Connection, PublicKey } = require('@solana/web3.js');
async function run() {
  const conn = new Connection('https://stylish-necessary-yard.solana-mainnet.quiknode.pro/92b87bac72d9a4622bf90d37461da80d86f8e850/');
  const pubkey = new PublicKey('Gt6MM3JA2HeJRU7x6tp5yUBVZrTFeMscs6S5gg8BpRqd');
  
  console.log("Fetching signatures for Gt6MM3JA2HeJRU7x6tp5yUBVZrTFeMscs6S5gg8BpRqd...");
  const sigs = await conn.getSignaturesForAddress(pubkey, { limit: 10 });
  
  if (sigs.length === 0) {
      console.log('No signatures found.');
      return;
  }
  
  for (const sig of sigs) {
      console.log(`\n--- Sig: ${sig.signature} ---`);
      console.log(`Time: ${new Date(sig.blockTime * 1000).toISOString()}`);
      
      const tx = await conn.getParsedTransaction(sig.signature, { maxSupportedTransactionVersion: 0 });
      if (!tx) {
          console.log('Tx not found or expired.');
          continue;
      }
      
      console.log(`Program IDs involved:`);
      const progIds = tx.transaction.message.instructions.map(ix => ix.programId.toString());
      console.log([...new Set(progIds)]);
      
      console.log('Account balances changes:');
      for (let i = 0; i < tx.meta.preBalances.length; i++) {
          const pre = tx.meta.preBalances[i];
          const post = tx.meta.postBalances[i];
          const diff = post - pre;
          if (diff !== 0) {
              const account = tx.transaction.message.accountKeys[i];
              console.log(`  ${account.pubkey.toString()}: ${diff / 1e9} SOL`);
          }
      }
      
      console.log('Token balance changes:');
      if (tx.meta.preTokenBalances && tx.meta.postTokenBalances) {
          const tokenChanges = {};
          tx.meta.preTokenBalances.forEach(tb => {
              tokenChanges[tb.accountIndex] = { pre: tb.uiTokenAmount.uiAmount, post: 0, mint: tb.mint, owner: tb.owner };
          });
          tx.meta.postTokenBalances.forEach(tb => {
              if (!tokenChanges[tb.accountIndex]) {
                  tokenChanges[tb.accountIndex] = { pre: 0, post: tb.uiTokenAmount.uiAmount, mint: tb.mint, owner: tb.owner };
              } else {
                  tokenChanges[tb.accountIndex].post = tb.uiTokenAmount.uiAmount;
              }
          });
          
          for (const [idx, data] of Object.entries(tokenChanges)) {
              if (data.pre !== data.post) {
                  console.log(`  Owner: ${data.owner} | Mint: ${data.mint} | Change: ${data.post - data.pre}`);
              }
          }
      }
  }
}
run().catch(console.error);
