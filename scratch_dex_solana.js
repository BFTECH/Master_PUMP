const https = require('https');

https.get('https://api.dexscreener.com/latest/dex/search?q=CASHCAT', (res) => {
  let data = '';
  res.on('data', chunk => data += chunk);
  res.on('end', () => {
    const result = JSON.parse(data);
    if (result.pairs && result.pairs.length > 0) {
      const solanaPairs = result.pairs.filter(p => p.chainId === 'solana');
      for (const pair of solanaPairs) {
        console.log(`Found Solana CASHCAT Mint: ${pair.baseToken.address} | Name: ${pair.baseToken.name}`);
      }
    } else {
      console.log('No results');
    }
  });
}).on('error', console.error);
