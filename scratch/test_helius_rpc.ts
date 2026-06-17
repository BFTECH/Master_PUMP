async function main() {
  const url = 'https://mainnet.helius-rpc.com/?api-key=771f5184-9f24-44f4-8dc6-f7988d31f0e0';
  
  console.log(`Querying Helius JSON-RPC: ${url}`);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getSlot'
      })
    });
    
    console.log(`Status: ${response.status} ${response.statusText}`);
    const json = await response.json();
    console.log('JSON Response:', JSON.stringify(json, null, 2));
  } catch (err: any) {
    console.error('Error fetching:', err.message);
  }
}

main();
