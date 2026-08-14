/**
 * migrate-identity-status — G0 containment migration
 * ==================================================
 * Degrades historical `IdentityCorrelation{status:'VERIFIED'}` documents that
 * were produced exclusively by the (unreliable) on-chain engine.
 *
 * Rules (from the forensic audit):
 *   - FomoIdentity exists AND wallet equal      → keep VERIFIED (reconcile)
 *   - FomoIdentity exists AND wallet different  → CONFLICT
 *     (unless the on-chain wallet is a legitimate historical wallet → CORRELATED)
 *   - No FomoIdentity                            → CANDIDATE
 *
 * NEVER deletes documents. The previous status is preserved in `previousStatus`.
 *
 * Usage:
 *   npx ts-node scripts/migrate-identity-status.ts            # apply
 *   npx ts-node scripts/migrate-identity-status.ts --dry-run  # report only
 */

import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

const mongoose = require('mongoose');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await mongoose.connect(MONGO_URI);
  const db = mongoose.connection.db;

  const corr = db.collection('identitycorrelations');
  const identities = db.collection('fomoidentities');

  const verified = await corr.find({ status: 'VERIFIED' }).toArray();
  console.log(`Found ${verified.length} IdentityCorrelation with status=VERIFIED`);

  let keep = 0, conflict = 0, candidate = 0, historical = 0, skipped = 0;

  for (const doc of verified) {
    const handle = String(doc.fomoHandle || '').toLowerCase().replace(/^@/, '');
    const wallet = doc.verifiedWallet || null;

    if (!handle) {
      console.log(`  ⚠️ skip (no handle) _id=${doc._id}`);
      skipped++;
      continue;
    }

    // Authoritative identity for this handle. Only a VERIFIED identity counts
    // as ground truth (matches the engine's loadGroundTruth contract).
    const idents = await identities.find({ handle }).toArray();
    const active = idents.find((i: any) => i.isActive && i.verified);

    let newStatus: string;
    let reason: string;

    if (active && active.wallet) {
      const prev = new Set<string>((active.previousWallets || []).filter(Boolean));
      for (const i of idents) if (i.wallet && i.wallet !== active.wallet) prev.add(i.wallet);

      if (wallet === active.wallet) {
        newStatus = 'VERIFIED';
        reason = 'GROUND_TRUTH_MATCH (reconciled)';
        keep++;
      } else if (wallet && prev.has(wallet)) {
        newStatus = 'CORRELATED';
        reason = 'HISTORICAL_WALLET_MATCH';
        historical++;
      } else {
        newStatus = 'CONFLICT';
        reason = 'GROUND_TRUTH_MISMATCH';
        conflict++;
      }
    } else {
      newStatus = 'CANDIDATE';
      reason = 'NO_GROUND_TRUTH';
      candidate++;
    }

    const update: any = {
      $set: {
        status: newStatus,
        previousStatus: doc.status || 'VERIFIED',
        lastAttributedWallet: wallet || doc.lastAttributedWallet || null,
        groundTruthWallet: active?.wallet || null,
        groundTruthSource: active?.verificationSource || null,
        groundTruthAsOf: active ? new Date() : null,
        updatedAt: new Date(),
      },
    };

    if (dryRun) {
      console.log(`  [dry-run] @${handle}: VERIFIED → ${newStatus} (${reason})`);
    } else {
      await corr.updateOne({ _id: doc._id }, update);
      console.log(`  ✅ @${handle}: VERIFIED → ${newStatus} (${reason})`);
    }
  }

  console.log('\n═══════════════════════════════════════════');
  console.log(` Summary${dryRun ? ' (DRY RUN)' : ''}`);
  console.log('═══════════════════════════════════════════');
  console.log(`  total VERIFIED found : ${verified.length}`);
  console.log(`  kept VERIFIED (match): ${keep}`);
  console.log(`  → CONFLICT           : ${conflict}`);
  console.log(`  → CORRELATED (hist.) : ${historical}`);
  console.log(`  → CANDIDATE          : ${candidate}`);
  console.log(`  skipped              : ${skipped}`);
  console.log('═══════════════════════════════════════════');

  process.exit(0);
}

main().catch((e) => { console.error('Fatal:', e); process.exit(1); });
