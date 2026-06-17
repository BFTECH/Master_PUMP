async function main() {
  const address = '5jzYkiyPaFgpZ5hPnTJ511XitqGUxwACYYZ2bCczpump';
  const apiKey = '771f5184-9f24-44f4-8dc6-f7988d31f0e0';
  const apiUrl = `https://api-mainnet.helius-rpc.com/v0/addresses/${address}/transactions?api-key=${apiKey}&limit=5`;
  
  console.log(`Querying: ${apiUrl}`);
  try {
    const response = await fetch(apiUrl);
    console.log(`Status: ${response.status} ${response.statusText}`);
    const text = await response.text();
    console.log('Response body:', text);
  } catch (err: any) {
    console.error('Error fetching:', err.message);
  }
}

main();
