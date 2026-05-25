const { Connection, PublicKey } = require('@solana/web3.js');

async function test() {
  const rpc = new Connection('https://solana-mainnet.g.alchemy.com/v2/RKokfIWEznk5meWI7pwMl');
  const mint = 'GGviy2sbCwpjwiV8vFE7Qp2U1TtjzvX3Um8LfsTkpump';
  try {
    console.log('Fetching largest accounts from Alchemy...');
    const res = await rpc.getTokenLargestAccounts(new PublicKey(mint));
    console.log('Result:', JSON.stringify(res, null, 2));
  } catch (err) {
    console.error('Error:', err);
  }
}
test();
