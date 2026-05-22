const { Connection, PublicKey } = require('@solana/web3.js');

async function test() {
  const rpc = new Connection('https://mainnet.helius-rpc.com/?api-key=690983ee-d6ad-49bb-800e-7a9673c12244');
  const mint = 'GGviy2sbCwpjwiV8vFE7Qp2U1TtjzvX3Um8LfsTkpump';
  const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
  try {
    const accs = await rpc.getProgramAccounts(TOKEN_2022_PROGRAM_ID, {
      filters: [
        { memcmp: { offset: 0, bytes: mint } }
      ]
    });
    console.log('Holders count:', accs.length);
  } catch (err) {
    console.error(err);
  }
}
test();
