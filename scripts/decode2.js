const bs58 = require('bs58');
const { Connection, PublicKey } = require('@solana/web3.js');

const mapping = {
  'a': 'u',
  'S': '8',
  '1': 'f',
  'd': 'D',
  'H': 'h',
  'e': 'c'
};

function decodeFomoWallet(obfuscated) {
  let decoded = '';
  for (const char of obfuscated) {
    if (mapping[char]) {
      decoded += mapping[char];
    } else {
      decoded += char;
    }
  }
  return decoded;
}

async function run() {
  const etherMonkObf = 'Gt6MM3JA2HeJRU7x6tp5yUBVZrTFeMscs6S5gg8BpRqd';
  const decoded = decodeFomoWallet(etherMonkObf);
  
  console.log(`Obfuscated: ${etherMonkObf}`);
  console.log(`Decoded:    ${decoded}`);
  
  try {
    const pubkey = new PublicKey(decoded);
    console.log(`Valid Base58 Address!`);
    console.log(`Checking signatures for ${decoded}...`);
    
    const conn = new Connection('https://stylish-necessary-yard.solana-mainnet.quiknode.pro/92b87bac72d9a4622bf90d37461da80d86f8e850/');
    const sigs = await conn.getSignaturesForAddress(pubkey, { limit: 10 });
    if (sigs.length === 0) {
      console.log('No signatures found for decoded address.');
    } else {
      console.log(`Found ${sigs.length} signatures! This is likely the real wallet!`);
      for (const sig of sigs) {
        console.log(` - ${sig.signature} at ${new Date(sig.blockTime * 1000).toISOString()}`);
      }
    }
  } catch (e) {
    console.log(`Invalid address: ${e.message}`);
  }
}

run().catch(console.error);
