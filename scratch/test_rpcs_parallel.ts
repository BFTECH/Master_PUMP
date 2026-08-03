import { Connection } from '@solana/web3.js';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../.env') });

const urls: Record<string, string | undefined> = {
  HELIUS_RPC_URL: process.env.HELIUS_RPC_URL,
  HELIUS_RPC_URL_1: process.env.HELIUS_RPC_URL_1,
  SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
  ALCHEMY_RPC_URL: process.env.ALCHEMY_RPC_URL,
  GETBLOCK_RPC_URL: process.env.GETBLOCK_RPC_URL,
  VALIDATION_CLOUD_RPC_URL: process.env.VALIDATION_CLOUD_RPC_URL
};

async function checkUrl(name: string, url: string | undefined) {
  if (!url) {
    console.log(`[${name}] NOT CONFIGURED`);
    return;
  }
  const start = Date.now();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);

    const conn = new Connection(url, {
      fetch: (input, init) => {
        return fetch(input as any, {
          ...init,
          signal: controller.signal
        } as any);
      }
    });

    const slot = await conn.getSlot('confirmed');
    clearTimeout(timeoutId);
    const latency = Date.now() - start;
    console.log(`[${name}] OK | Latency: ${latency}ms | Slot: ${slot}`);
  } catch (err: any) {
    console.log(`[${name}] ERROR | Time: ${Date.now() - start}ms | Err: ${err.message}`);
  }
}

async function run() {
  console.log("=== Checking Solana RPC Endpoints (Parallel, 4s timeout) ===");
  await Promise.all(
    Object.entries(urls).map(([name, url]) => checkUrl(name, url))
  );
  console.log("=====================================");
}

run();
