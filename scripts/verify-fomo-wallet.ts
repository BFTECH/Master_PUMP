/**
 * verify-fomo-wallet — Manual FOMO Identity Verification
 * =======================================================
 * Registers a FOMO Family handle ↔ Solana wallet relationship
 * obtained manually via the FomoScan browser extension.
 *
 * This script:
 * 1. Validates handle + wallet format
 * 2. Handles wallet rotation (old → inactive, new → active)
 * 3. Preserves historical relationships
 * 4. Marks verificationSource = 'fomoscan_extension'
 *
 * Usage:
 *   npx ts-node scripts/verify-fomo-wallet.ts \
 *     --handle=frankdegods \
 *     --wallet=9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM \
 *     [--rank=7] \
 *     [--period=all] \
 *     [--displayName="Frank DeGods"] \
 *     [--followers=125000]
 *
 * Batch mode:
 *   npx ts-node scripts/verify-fomo-wallet.ts --batch=handles.json
 *   (JSON: [{"handle":"...","wallet":"...","rank":7},...])
 */

import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

const mongoose = require('mongoose');
const { PublicKey } = require('@solana/web3.js');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

interface VerifyInput {
  handle: string;
  wallet: string;
  rank?: number;
  period?: '24h' | '7d' | '30d' | 'all';
  displayName?: string;
  followers?: number;
  following?: number;
}

async function main() {
  const args = process.argv.slice(2);
  const batchFile = args.find(a => a.startsWith('--batch='))?.split('=')[1];

  await mongoose.connect(MONGO_URI);
  const db = mongoose.connection.db;

  let entries: VerifyInput[];

  if (batchFile) {
    const fs = require('fs');
    entries = JSON.parse(fs.readFileSync(batchFile, 'utf-8'));
    console.log(`Batch mode: ${entries.length} entries from ${batchFile}`);
  } else {
    const handle = args.find(a => a.startsWith('--handle='))?.split('=')[1];
    const wallet = args.find(a => a.startsWith('--wallet='))?.split('=')[1];
    const rank = parseInt(args.find(a => a.startsWith('--rank='))?.split('=')[1] || '') || undefined;
    const period = args.find(a => a.startsWith('--period='))?.split('=')[1] as any;
    const displayName = args.find(a => a.startsWith('--displayName='))?.split('=')[1];
    const followers = parseInt(args.find(a => a.startsWith('--followers='))?.split('=')[1] || '') || undefined;

    if (!handle || !wallet) {
      console.error('Usage: --handle=<fomo_handle> --wallet=<solana_address> [--rank=N] [--period=all]');
      process.exit(1);
    }

    entries = [{ handle, wallet, rank, period, displayName, followers }];
  }

  console.log('═══════════════════════════════════════════');
  console.log(' FOMO Wallet Verification');
  console.log('═══════════════════════════════════════════\n');

  for (const entry of entries) {
    console.log(`Processing: @${entry.handle} → ${entry.wallet.substring(0, 12)}...`);

    // 1. Validate
    const normalizedHandle = entry.handle.toLowerCase().replace(/^@/, '');
    if (!normalizedHandle) {
      console.log('  ❌ Invalid handle (empty)');
      continue;
    }

    try {
      new PublicKey(entry.wallet);
    } catch {
      console.log('  ❌ Invalid Solana wallet format');
      continue;
    }

    // 2. Check existing
    const existing = await db.collection('fomoidentities').findOne({
      handle: normalizedHandle, wallet: entry.wallet
    });
    const currentActive = await db.collection('fomoidentities').findOne({
      handle: normalizedHandle, isActive: true, wallet: { $ne: entry.wallet }
    });

    if (existing && existing.isActive && existing.verified && existing.verificationSource === 'fomoscan_extension') {
      console.log('  ⏭️  Already verified and active. Skipping.');
      continue;
    }

    const now = new Date();

    // 3. Handle wallet rotation: deactivate old
    if (currentActive) {
      console.log(`  🔄 Wallet rotation detected: ${currentActive.wallet.substring(0, 12)}... → ${entry.wallet.substring(0, 12)}...`);
      await db.collection('fomoidentities').updateOne(
        { _id: currentActive._id },
        {
          $set: { isActive: false, deactivatedAt: now, lastUpdated: now },
          $addToSet: { previousWallets: entry.wallet }
        }
      );
    }

    // 4. Upsert with verification
    if (existing) {
      // Reactivate existing
      await db.collection('fomoidentities').updateOne(
        { _id: existing._id },
        {
          $set: {
            isActive: true,
            verified: true,
            verificationSource: 'fomoscan_extension',
            lastVerifiedAt: now,
            lastUpdated: now,
            displayName: entry.displayName || existing.displayName,
            followers: entry.followers ?? existing.followers,
          },
          $addToSet: {
            previousWallets: currentActive?.wallet || null
          }
        }
      );
      console.log('  ✅ Reactivated + verified');
    } else {
      // New identity
      await db.collection('fomoidentities').insertOne({
        handle: normalizedHandle,
        wallet: entry.wallet,
        verified: true,
        isActive: true,
        verificationSource: 'fomoscan_extension',
        source: 'manual',
        tiers: ['VERIFIED'],
        displayName: entry.displayName || normalizedHandle,
        followers: entry.followers || 0,
        following: entry.following || 0,
        firstSeenAt: now,
        lastVerifiedAt: now,
        discoveredAt: now,
        lastUpdated: now,
        previousWallets: currentActive ? [currentActive.wallet] : [],
        previousHandles: [],
      });
      console.log('  ✅ Created + verified');
    }

    // 5. Upsert FomoTraderRanking if rank provided
    if (entry.rank) {
      await db.collection('fomotraderrankings').updateOne(
        {
          handle: normalizedHandle,
          period: entry.period || 'all',
          observedAt: { $gte: new Date(now.getTime() - 3600000) }
        },
        {
          $set: {
            handle: normalizedHandle,
            period: entry.period || 'all',
            rank: entry.rank,
            solanaWallet: entry.wallet,
            verified: true,
            source: 'manual',
            followers: entry.followers || 0,
            observedAt: now,
          }
        },
        { upsert: true }
      );
      if (entry.rank <= 10) {
        await db.collection('fomoidentities').updateOne(
          { handle: normalizedHandle, wallet: entry.wallet },
          { $addToSet: { tiers: 'TOP_10' } }
        );
      } else if (entry.rank <= 50) {
        await db.collection('fomoidentities').updateOne(
          { handle: normalizedHandle, wallet: entry.wallet },
          { $addToSet: { tiers: 'TOP_50' } }
        );
      }
      console.log(`  📊 Rank #${entry.rank} (${entry.period || 'all'}) recorded`);
    }

    // 6. Ensure SmartWallet exists
    const sw = await db.collection('smartwallets').findOne({ address: entry.wallet });
    if (!sw) {
      await db.collection('smartwallets').insertOne({
        address: entry.wallet,
        wallet: entry.wallet,
        chain: 'solana',
        reputation: 'OBSERVED',
        fomoHandle: normalizedHandle,
        fomoDisplayName: entry.displayName || normalizedHandle,
        firstSeenAt: now,
        lastActiveAt: now,
      });
      console.log('  📝 SmartWallet record created');
    } else if (!sw.fomoHandle) {
      await db.collection('smartwallets').updateOne(
        { address: entry.wallet },
        { $set: { fomoHandle: normalizedHandle, fomoDisplayName: entry.displayName || normalizedHandle } }
      );
    }
  }

  // Summary
  const verified = await db.collection('fomoidentities').countDocuments({ verified: true });
  const active = await db.collection('fomoidentities').countDocuments({ verified: true, isActive: true });
  console.log(`\n✅ Done. Verified: ${verified} | Active verified: ${active}`);
  process.exit(0);
}

main().catch(e => { console.error('Fatal:', e); process.exit(1); });
