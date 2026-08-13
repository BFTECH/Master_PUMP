const { Connection, PublicKey } = require('@solana/web3.js');

async function main() {
  const conn = new Connection('https://stylish-necessary-yard.solana-mainnet.quiknode.pro/92b87bac72d9a4622bf90d37461da80d86f8e850/');
  const mint = new PublicKey('3grmULXrnQyN2A5LFStKFeSQsWvZjzNDsDVVLknFpump');
  
  const target = "Gt6MM3JA2HeJRU7x6tp5yUBVZrTFeMscs6S5gg8BpRqd";
  
  const largest = await conn.getTokenLargestAccounts(mint);
  
  for (let i = 0; i < largest.value.length; i++) {
      const acc = largest.value[i];
      try {
          const info = await conn.getParsedAccountInfo(acc.address);
          if (info.value && info.value.data && info.value.data.parsed) {
              const owner = info.value.data.parsed.info.owner;
              
              let matches = 0;
              for(let j=0; j<Math.min(owner.length, target.length); j++) {
                  if (owner[j] === target[j]) matches++;
              }
              
              if (matches > 5) {
                  console.log(`MATCH FOUND! Owner: ${owner} | Matches: ${matches} | Amount: ${acc.uiAmount}`);
              }
          }
      } catch (e) {}
  }
  console.log("Done");
}

main().catch(console.error);
