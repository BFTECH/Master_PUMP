const { Connection, PublicKey } = require('@solana/web3.js');

async function main() {
  const conn = new Connection('https://stylish-necessary-yard.solana-mainnet.quiknode.pro/92b87bac72d9a4622bf90d37461da80d86f8e850/');
  const mint = new PublicKey('3grmULXrnQyN2A5LFStKFeSQsWvZjzNDsDVVLknFpump');
  
  console.log("Fetching largest accounts for CASHCAT...");
  const largest = await conn.getTokenLargestAccounts(mint);
  
  console.log(`Found ${largest.value.length} large accounts.`);
  
  for (let i = 0; i < Math.min(10, largest.value.length); i++) {
      const acc = largest.value[i];
      // get the actual wallet owner of this token account
      try {
          const info = await conn.getParsedAccountInfo(acc.address);
          if (info.value && info.value.data && info.value.data.parsed) {
              const owner = info.value.data.parsed.info.owner;
              console.log(`${i+1}. Owner: ${owner} | Amount: ${acc.uiAmount} | TokenAcc: ${acc.address.toString()}`);
          } else {
              console.log(`${i+1}. TokenAcc: ${acc.address.toString()} | Amount: ${acc.uiAmount} (could not parse owner)`);
          }
      } catch (e) {
          console.log(`${i+1}. Error parsing ${acc.address.toString()}`);
      }
  }
}

main().catch(console.error);
