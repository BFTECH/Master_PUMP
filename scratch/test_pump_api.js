async function test() {
  try {
    const mint = 'GGviy2sbCwpjwiV8vFE7Qp2U1TtjzvX3Um8LfsTkpump';
    console.log('Fetching coin info from pump.fun...');
    const res = await fetch(`https://frontend-api-v3.pump.fun/coins/${mint}`);
    const data = await res.json();
    console.log('Coin data:', JSON.stringify(data, null, 2));

    console.log('Fetching SOL price from pump.fun...');
    const solPriceRes = await fetch('https://frontend-api-v3.pump.fun/sol-price');
    const solPriceData = await solPriceRes.json();
    console.log('SOL Price data:', JSON.stringify(solPriceData, null, 2));
  } catch (err) {
    console.error('Error:', err);
  }
}
test();
