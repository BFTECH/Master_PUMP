/**
 * test_solana_tracker.ts
 * Quick test of SolanaTrackerClient against a known Pump.fun token.
 * Run with: npx ts-node scratch/test_solana_tracker.ts
 *
 * Prerequisites:
 *   export SOLANA_TRACKER_API_KEY="your-key-here"
 *   (or set in /var/www/master_pump/.env)
 */
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

import { SolanaTrackerClient, BondingCurveData } from '../src/providers/SolanaTrackerClient';

// Test with a well-known Pump.fun token (replace with any valid mint)
const TEST_MINTS = [
  'HLrmwfYoru7hNnGmm8Cg7NNCi1EL7xsJbkXD3AFUpump', // BADDIES
  'ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82',    // BONKbot
];

async function main() {
  const apiKey = process.env.SOLANA_TRACKER_API_KEY;
  if (!apiKey) {
    console.log('❌ SOLANA_TRACKER_API_KEY not set.');
    console.log('   Get a free key at: https://www.solanatracker.io/account/data-api');
    console.log('   Then: export SOLANA_TRACKER_API_KEY="your-key"');
    process.exit(1);
  }

  SolanaTrackerClient.setApiKey(apiKey);

  for (const mint of TEST_MINTS) {
    console.log(`\n🔍 Fetching ${mint.substring(0, 12)}...`);
    const data = await SolanaTrackerClient.getTokenData(mint);

    if (!data) {
      console.log('   ❌ No data returned');
      continue;
    }

    console.log(`   Symbol:        ${data.symbol}`);
    console.log(`   Name:          ${data.name}`);
    console.log(`   Curve Progress: ${data.curveProgress != null ? data.curveProgress.toFixed(1) + '%' : 'N/A'}`);
    console.log(`   Curve Complete: ${data.curveComplete}`);
    console.log(`   Graduated:      ${data.graduated}`);
    console.log(`   Market Cap:     $${(data.marketCap / 1000).toFixed(1)}k`);
    console.log(`   Liquidity:      $${(data.liquidity / 1000).toFixed(1)}k`);
    console.log(`   Holders:        ${data.holders}`);
    console.log(`   Risk Score:     ${data.riskScore ?? 'N/A'}`);

    if (data.bondingPool) {
      console.log(`   Pool:           ${data.bondingPool.poolAddress.substring(0, 12)}...`);
      console.log(`   Pool Progress:  ${data.bondingPool.progress.toFixed(1)}%`);
    }
  }

  console.log(`\n📊 Stats: ${JSON.stringify(SolanaTrackerClient.getStats())}\n`);
}

main().catch(e => {
  console.error('FATAL:', e.message);
  process.exit(1);
});
