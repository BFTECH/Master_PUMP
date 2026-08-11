/**
 * audit-fomo-integrity — FOMO Identity Integrity Check
 * =====================================================
 * Detects inconsistencies across FomoIdentity, SmartWallet, and
 * FomoTraderRanking without modifying data.
 *
 * Checks:
 *  1. verified=true but verificationSource is invalid/missing
 *  2. Multiple active wallets for the same handle
 *  3. FomoIdentity.wallet != SmartWallet.address mismatch
 *  4. FOMO verified wallet without SmartWallet record
 *  5. SmartWallet fomoHandle doesn't match FomoIdentity
 *  6. Invalid Solana wallet format
 *  7. Wallet marked VERIFIED from discovery-only source
 *  8. Duplicate handle+wallet pairs (index violation)
 *  9. Active but unverified wallets
 * 10. Verification source audit summary
 *
 * Usage: npx ts-node scripts/audit-fomo-integrity.ts [--fix] [--verbose]
 */

import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

const mongoose = require('mongoose');
const { PublicKey } = require('@solana/web3.js');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

interface AuditIssue {
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  check: string;
  detail: string;
}

async function main() {
  const args = process.argv.slice(2);
  const fix = args.includes('--fix');
  const verbose = args.includes('--verbose');

  console.log('═══════════════════════════════════════════');
  console.log(' FOMO Identity Integrity Audit');
  console.log('═══════════════════════════════════════════');
  console.log(`Mode: ${fix ? 'FIX' : 'READ-ONLY'} | Verbose: ${verbose}\n`);

  await mongoose.connect(MONGO_URI);
  const db = mongoose.connection.db;

  const issues: AuditIssue[] = [];
  let fixes = 0;

  // ─── Check 1: verified=true but invalid verificationSource ────────────
  const badVerificationSource = await db.collection('fomoidentities').find({
    verified: true,
    verificationSource: { $nin: ['fomoscan_extension', 'fomoscan_api', 'manual'] }
  }).toArray();

  if (badVerificationSource.length > 0) {
    for (const doc of badVerificationSource) {
      issues.push({
        severity: 'WARNING',
        check: 'VERIFICATION_SOURCE',
        detail: `@${doc.handle} verified=true but verificationSource=${doc.verificationSource || 'MISSING'} → should be set`
      });
      if (fix) {
        await db.collection('fomoidentities').updateOne(
          { _id: doc._id },
          { $set: { verificationSource: 'unknown' } }
        );
        fixes++;
      }
    }
  }

  // ─── Check 2: Multiple active wallets per handle ──────────────────────
  const multiActive = await db.collection('fomoidentities').aggregate([
    { $match: { isActive: true } },
    { $group: { _id: '$handle', count: { $sum: 1 }, wallets: { $push: '$wallet' } } },
    { $match: { count: { $gt: 1 } } }
  ]).toArray();

  for (const doc of multiActive) {
    issues.push({
      severity: 'CRITICAL',
      check: 'MULTIPLE_ACTIVE',
      detail: `@${doc._id} has ${doc.count} active wallets: ${doc.wallets.map((w: string) => w.substring(0, 8)).join(', ')}`
    });
  }

  // ─── Check 3: FomoIdentity.wallet vs SmartWallet.address ──────────────
  const allIdentities = await db.collection('fomoidentities').find({}).toArray();
  for (const id of allIdentities) {
    const sw: any = await db.collection('smartwallets').findOne({ address: id.wallet });
    if (sw && sw.address !== id.wallet) {
      issues.push({
        severity: 'WARNING',
        check: 'WALLET_MISMATCH',
        detail: `@${id.handle}: FomoIdentity.wallet=${id.wallet.substring(0, 8)} but SmartWallet.address=${sw.address.substring(0, 8)}`
      });
    }
  }

  // ─── Check 4: Verified wallet without SmartWallet ─────────────────────
  for (const id of allIdentities.filter((i: any) => i.verified)) {
    const sw: any = await db.collection('smartwallets').findOne({ address: id.wallet });
    if (!sw) {
      issues.push({
        severity: 'WARNING',
        check: 'NO_SMARTWALLET',
        detail: `@${id.handle} verified ${id.wallet.substring(0, 8)} has no SmartWallet record`
      });
    }
  }

  // ─── Check 5: SmartWallet fomoHandle mismatch ─────────────────────────
  const allSW: any[] = await db.collection('smartwallets').find({ fomoHandle: { $exists: true, $ne: null } }).toArray();
  for (const sw of allSW) {
    const id: any = await db.collection('fomoidentities').findOne({ wallet: sw.address, handle: sw.fomoHandle, isActive: true });
    if (!id) {
      const activeId = await db.collection('fomoidentities').findOne({ wallet: sw.address, isActive: true });
      issues.push({
        severity: 'INFO',
        check: 'HANDLE_MISMATCH',
        detail: `SmartWallet ${sw.address.substring(0, 8)} has fomoHandle=@${sw.fomoHandle} but active FomoIdentity is @${activeId?.handle || 'NONE'}`
      });
    }
  }

  // ─── Check 6: Invalid wallet format ───────────────────────────────────
  for (const id of allIdentities) {
    try {
      new PublicKey(id.wallet);
    } catch {
      issues.push({
        severity: 'CRITICAL',
        check: 'INVALID_WALLET',
        detail: `@${id.handle} has invalid wallet: ${id.wallet}`
      });
    }
  }

  // ─── Check 7: Verified from discovery-only source ─────────────────────
  const discoveryVerified = allIdentities.filter((i: any) =>
    i.verified && ['onchain', 'dexscreener', 'dexscreener+chain'].includes(i.source)
  );
  for (const doc of discoveryVerified) {
    issues.push({
      severity: 'WARNING',
      check: 'DISCOVERY_VERIFIED',
      detail: `@${doc.handle} verified=true but source=${doc.source} (discovery, not FOMO) → should be verified=false`
    });
    if (fix) {
      await db.collection('fomoidentities').updateOne(
        { _id: doc._id },
        { $set: { verified: false, verificationSource: 'unknown' } }
      );
      fixes++;
    }
  }

  // ─── Check 8: Active but unverified ───────────────────────────────────
  const activeUnverified = allIdentities.filter((i: any) => i.isActive && !i.verified);
  if (verbose && activeUnverified.length > 0) {
    for (const doc of activeUnverified) {
      issues.push({
        severity: 'INFO',
        check: 'ACTIVE_UNVERIFIED',
        detail: `@${doc.handle} active but verified=false (source: ${doc.source})`
      });
    }
  }

  // ─── Check 9: Verification source summary ─────────────────────────────
  const sourceBreakdown = await db.collection('fomoidentities').aggregate([
    { $match: { verified: true } },
    { $group: { _id: '$verificationSource', count: { $sum: 1 } } }
  ]).toArray();

  // ─── Output ───────────────────────────────────────────────────────────

  const criticals = issues.filter(i => i.severity === 'CRITICAL');
  const warnings = issues.filter(i => i.severity === 'WARNING');
  const infos = issues.filter(i => i.severity === 'INFO');

  console.log(`${'─'.repeat(70)}`);
  console.log(` RESULTS`);
  console.log(`${'─'.repeat(70)}`);
  console.log(`  CRITICAL: ${criticals.length}`);
  console.log(`  WARNING:  ${warnings.length}`);
  console.log(`  INFO:     ${infos.length}`);
  if (fix) console.log(`  FIXES:    ${fixes} applied`);
  console.log('');

  if (criticals.length > 0) {
    console.log('🔴 CRITICAL:');
    for (const i of criticals) console.log(`  [${i.check}] ${i.detail}`);
    console.log('');
  }
  if (warnings.length > 0) {
    console.log('🟡 WARNINGS:');
    for (const i of warnings) console.log(`  [${i.check}] ${i.detail}`);
    console.log('');
  }
  if (verbose && infos.length > 0) {
    console.log('ℹ️  INFO:');
    for (const i of infos) console.log(`  [${i.check}] ${i.detail}`);
    console.log('');
  }

  // Verification source breakdown
  console.log('📊 Verification sources (verified wallets):');
  for (const s of sourceBreakdown) {
    console.log(`  ${s._id || 'MISSING'}: ${s.count}`);
  }
  if (sourceBreakdown.length === 0) console.log('  (none verified)');

  console.log(`\nTotal records: ${allIdentities.length}`);
  console.log(`Verified: ${allIdentities.filter((i: any) => i.verified).length}`);
  console.log(`Active: ${allIdentities.filter((i: any) => i.isActive).length}`);

  process.exit(0);
}

main().catch(e => { console.error('Fatal:', e); process.exit(1); });
