const { Connection, PublicKey } = require('@solana/web3.js');
const rpc = new Connection('https://api.mainnet-beta.solana.com');
rpc.getAccountInfo(new PublicKey('GGviy2sbCwpjwiV8vFE7Qp2U1TtjzvX3Um8LfsTkpump')).then(info => {
  console.log('Owner Program:', info?.owner.toBase58());
}).catch(console.error);
