const https = require('https');

https.get('https://api.dexscreener.com/latest/dex/search?q=CASHCAT', (res) => {
  let data = '';
  res.on('data', chunk => data += chunk);
  res.on('end', () => {
    const result = JSON.parse(data);
    if (result.pairs && result.pairs.length > 0) {
      const pair = result.pairs.find(p => p.baseToken.symbol.toUpperCase() === 'CASHCAT' || p.baseToken.name.toUpperCase().includes('CASHCAT'));
      if (pair) {
        console.log('Found CASHCAT Mint:', pair.baseToken.address);
        console.log('Pair:', pair.pairAddress);
      } else {
        console.log('Not found in pairs');
      }
    } else {
      console.log('No results');
    }
  });
}).on('error', console.error);
