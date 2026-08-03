import { Connection, PublicKey } from '@solana/web3.js';
import * as dotenv from 'dotenv';

dotenv.config();

const RPC_ENDPOINTS = [
  { name: 'HELIUS_RPC_URL', url: process.env.HELIUS_RPC_URL || '' },
  { name: 'SOLANA_RPC_URL (Alchemy)', url: process.env.SOLANA_RPC_URL || '' },
  { name: 'VALIDATION_CLOUD_RPC_URL (QuikNode)', url: process.env.VALIDATION_CLOUD_RPC_URL || '' },
  { name: 'GETBLOCK_RPC_URL (Shyft)', url: process.env.GETBLOCK_RPC_URL || '' }
];

const TEST_ADDRESS = new PublicKey('8nGWyeqsWtXKCg1PTaxTmRu3MX743yhHL74gcSkopump');

async function testRpc(name: string, url: string) {
  if (!url) {
    console.log(`[${name}] NOT CONFIGURED`);
    return;
  }
  const start = Date.now();
  try {
    const conn = new Connection(url);
    const version = await conn.getVersion();
    const slot = await conn.getSlot();
    console.log(`[${name}] Basic Ping SUCCESS: Version ${version['solana-core']}, Current Slot ${slot}`);
    
    // Now try getSignaturesForAddress
    const sigStart = Date.now();
    const sigs = await conn.getSignaturesForAddress(TEST_ADDRESS, { limit: 2 });
    console.log(`[${name}] Signatures SUCCESS: Found ${sigs.length} signatures, Latency: ${Date.now() - sigStart}ms`);
  } catch (err: any) {
    const elapsed = Date.now() - start;
    console.log(`[${name}] FAILED after ${elapsed}ms: ${err.message}`);
    // If it's a HTTP error, print response if possible
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress', params: [TEST_ADDRESS.toBase58(), { limit: 2 }] })
      });
      console.log(`[${name}] HTTP Status: ${response.status} ${response.statusText}`);
      const text = await response.text();
      console.log(`[${name}] HTTP Response Body: ${text.slice(0, 300)}`);
    } catch (fetchErr: any) {
      console.log(`[${name}] HTTP Test Failed: ${fetchErr.message}`);
    }
  }
}

async function run() {
  console.log("Starting detailed RPC tests including signatures...");
  for (const endpoint of RPC_ENDPOINTS) {
    console.log("-----------------------------------------");
    await testRpc(endpoint.name, endpoint.url);
  }
  console.log("-----------------------------------------");
}

run();
