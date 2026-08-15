/**
 * backtest-attribution.ts — Forensic backtest for the identity attribution V2.
 *
 * Part 1 (always): classification backtest.
 *   Compares the OLD on-chain attribution (IdentityCorrelation.verifiedWallet,
 *   preserved by the G0 migration) against the NEW state machine and against
 *   FomoIdentity ground truth. Reports agreement rate / precision / false
 *   positives / false negatives. No network I/O.
 *
 * Part 2 (--replay --limit N): live replay of the V2 pipeline.
 *   Re-runs analyzeLegs → GeckoTerminal composite matcher → getParsedTransaction
 *   → attributeWallets on a bounded sample of historical events whose handle has
 *   FomoIdentity ground truth, then compares the V2-attributed wallet vs GT.
 *   Respects GeckoTerminal's 2.5s delay (24 req/min).
 *
 * Usage:
 *   npx ts-node scripts/backtest-attribution.ts                  # Part 1 only
 *   npx ts-node scripts/backtest-attribution.ts --replay --limit 10
 */

import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

const mongoose = require('mongoose');
const axios = require('axios');
const { Connection } = require('@solana/web3.js');

import {
  analyzeLegs,
  attributeWallets,
  matchTrade,
  resolveIdentityStatus,
  AttributionConfig,
  TradeCandidate,
} from '../src/engines/fomo/attributionCore';
import { config } from '../src/shared/config';

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

const replay = process.argv.includes('--replay');
const limit = parseInt(process.argv.find((a) => a.startsWith('--limit='))?.split('=')[1] || '10', 10);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── Ground truth loader ─────────────────────────────────────────────────────
async function loadGroundTruthMap(db: any): Promise<Map<string, { wallet: string; previousWallets: string[] }>> {
  const idents = await db.collection('fomoidentities').find({ verified: true }).toArray();
  const byHandle = new Map<string, any[]>();
  for (const i of idents) {
    const list = byHandle.get(i.handle) || [];
    list.push(i);
    byHandle.set(i.handle, list);
  }

  const map = new Map<string, { wallet: string; previousWallets: string[] }>();
  for (const [handle, list] of byHandle) {
    const active = list.find((i: any) => i.isActive) || list[0];
    if (!active || !active.wallet) continue;
    const prev = new Set<string>((active.previousWallets || []).filter(Boolean));
    for (const i of list) if (i.wallet && i.wallet !== active.wallet) prev.add(i.wallet);
    map.set(handle, { wallet: active.wallet, previousWallets: Array.from(prev) });
  }
  return map;
}

// ─── GeckoTerminal helpers (rate-limited) ────────────────────────────────────
async function gtPools(token: string, k: number): Promise<string[]> {
  await sleep(2500);
  try {
    const res = await axios.get(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${token}/pools?page=1`, { timeout: 10000 });
    const data = res.data?.data || [];
    return data.slice(0, k).map((p: any) => p.attributes?.address || (p.id || '').replace('solana_', '')).filter((a: string) => a);
  } catch {
    return [];
  }
}

async function gtTrades(pool: string): Promise<TradeCandidate[]> {
  await sleep(2500);
  try {
    const res = await axios.get(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/trades?page=1`, { timeout: 10000 });
    const data = res.data?.data || [];
    return data.map((t: any) => ({
      txHash: t.attributes?.tx_hash,
      pool,
      fromToken: t.attributes?.from_token_address,
      toToken: t.attributes?.to_token_address,
      fromAmount: Number(t.attributes?.from_token_amount) || 0,
      toAmount: Number(t.attributes?.to_token_amount) || 0,
      blockTimestamp: new Date(t.attributes?.block_timestamp).getTime(),
    })).filter((t: TradeCandidate) => t.txHash);
  } catch {
    return [];
  }
}

// ─── Part 1: classification backtest ────────────────────────────────────────
async function part1(db: any, gtMap: Map<string, any>) {
  console.log('═══════════════════════════════════════════');
  console.log(' PART 1 — Classification backtest (old vs new vs GT)');
  console.log('═══════════════════════════════════════════');

  const oldVerified = await db.collection('identitycorrelations')
    .find({ previousStatus: 'VERIFIED' }).toArray();

  let withGt = 0, oldAgree = 0, oldConflict = 0, noGt = 0;
  let newVerified = 0, newConflict = 0, newCandidate = 0, newCorrelated = 0, newHistorical = 0;

  for (const doc of oldVerified) {
    const handle = String(doc.fomoHandle || '').toLowerCase().replace(/^@/, '');
    const oldWallet = doc.verifiedWallet || null;
    const gt = gtMap.get(handle) || null;

    if (!gt) {
      noGt++;
      newCandidate++;
      continue;
    }
    withGt++;

    // OLD attribution result.
    if (oldWallet && oldWallet === gt.wallet) oldAgree++;
    else if (oldWallet && gt.previousWallets.includes(oldWallet)) newHistorical++; // historical
    else oldConflict++;

    // NEW classification given the same (old) attributed wallet.
    const summary = {
      bestWallet: oldWallet || '',
      distinctSignatures: 1,
      distinctTokens: 1,
      aggregateConfidence: 0,
      candidates: [] as any[],
    };
    const r = resolveIdentityStatus({
      summary,
      groundTruth: { wallet: gt.wallet, previousWallets: gt.previousWallets },
      cfg: config.fomoAttribution as AttributionConfig,
    });
    if (r.status === 'VERIFIED') newVerified++;
    else if (r.status === 'CONFLICT') newConflict++;
    else if (r.status === 'CORRELATED') newCorrelated++;
    else if (r.status === 'CANDIDATE') newCandidate++;
  }

  console.log(`\nOld VERIFIED correlations (previousStatus=VERIFIED): ${oldVerified.length}`);
  console.log(`  with ground truth      : ${withGt}`);
  console.log(`  without ground truth   : ${noGt}`);
  console.log(`\nOLD attribution vs ground truth:`);
  console.log(`  agree                  : ${oldAgree}`);
  console.log(`  mismatch               : ${oldConflict}`);
  console.log(`  historical match       : ${newHistorical}`);
  console.log(`  old precision (verifiable) : ${withGt > 0 ? ((oldAgree / withGt) * 100).toFixed(1) : 'n/a'}%`);
  console.log(`  old agreement rate     : ${withGt > 0 ? ((oldAgree / withGt) * 100).toFixed(1) : 'n/a'}%`);
  console.log(`\nNEW state machine classification (same wallets):`);
  console.log(`  VERIFIED               : ${newVerified}`);
  console.log(`  CONFLICT               : ${newConflict}`);
  console.log(`  CORRELATED (historical): ${newCorrelated}`);
  console.log(`  CANDIDATE              : ${newCandidate}`);
  console.log(`  → new false VERIFIED   : ${newVerified} (must be 0 for wallets that don't match GT)`);
}

// ─── Part 2: live replay ────────────────────────────────────────────────────
async function part2(db: any, gtMap: Map<string, any>) {
  console.log('\n═══════════════════════════════════════════');
  console.log(` PART 2 — Live replay of V2 pipeline (limit=${limit})`);
  console.log('═══════════════════════════════════════════');

  const handles = Array.from(gtMap.keys());
  const events = await db.collection('fomotradeevents').find({
    fomoHandle: { $in: handles },
    correlationStatus: { $in: ['RESOLVED', 'UNMATCHED', 'PENDING'] },
  }).sort({ createdAt: -1 }).limit(limit).toArray();

  console.log(`Sampled ${events.length} events with ground truth.\n`);

  // GeckoTerminal /trades?page=1 only serves RECENT trades. Surface this so a
  // stale sample isn't mistaken for a matcher failure.
  if (events.length > 0) {
    const maxAgeMin = Math.round((Date.now() - new Date(events[0].createdAt).getTime()) / 60000);
    console.log(`⚠️  Newest sampled event is ${maxAgeMin}m old. GeckoTerminal only retains recent trades (page 1); older events will NOT match regardless of matcher quality.\n`);
  }

  const rpcUrl = config.quicknodeRpcUrl || config.validationCloudRpcUrl;
  const conn = new Connection(rpcUrl, 'confirmed');
  const cfg = config.fomoAttribution as AttributionConfig;

  let tradeMatched = 0, ambiguousTrade = 0, noTrade = 0;
  let attributed = 0, agree = 0, mismatch = 0, historical = 0, noCandidate = 0, txErrors = 0;

  const rows: string[] = [];

  for (const ev of events) {
    const handle = String(ev.fomoHandle || '').toLowerCase();
    const gt = gtMap.get(handle);

    // skip EVM / non-Solana
    const inA = ev.inTokenAddress || '';
    const outA = ev.outTokenAddress || '';
    if (inA.startsWith('0x') || outA.startsWith('0x')) continue;

    const legs = analyzeLegs({
      inTokenAddress: inA,
      outTokenAddress: outA,
      inHumanAmount: Number(ev.inHumanAmount) || 0,
      outHumanAmount: Number(ev.outHumanAmount) || 0,
    });
    if (!legs.valid || !legs.tokenAddress) continue;

    // Prefer the GeckoTerminal snapshot captured at ingestion (offline replay).
    // Fall back to live GT only when no snapshot exists.
    let trades: TradeCandidate[] = [];
    if (ev.gtSnapshot && Array.isArray(ev.gtSnapshot.trades) && ev.gtSnapshot.trades.length > 0) {
      trades = ev.gtSnapshot.trades as TradeCandidate[];
    } else {
      const pools = await gtPools(legs.tokenAddress, cfg.poolCandidates);
      if (pools.length === 0) { noTrade++; continue; }
      for (const p of pools) trades.push(...(await gtTrades(p)));
    }

    const eventTimeMs = new Date(ev.createdAt).getTime();
    const m = matchTrade(legs, trades, eventTimeMs, cfg);
    if (!m.matched || !m.txHash) {
      if (m.ambiguous) ambiguousTrade++; else noTrade++;
      continue;
    }
    tradeMatched++;

    let tx;
    try {
      tx = await conn.getParsedTransaction(m.txHash, { maxSupportedTransactionVersion: 0 });
    } catch (e) {
      txErrors++;
      continue;
    }
    if (!tx || !tx.meta || tx.meta.err) { txErrors++; continue; }

    const attr = attributeWallets(tx, legs, cfg);
    if (attr.candidates.length === 0 || attr.ambiguous) { noCandidate++; continue; }
    attributed++;

    const best = attr.candidates[0].wallet;
    let outcome = 'MISMATCH';
    if (gt && best === gt.wallet) { agree++; outcome = 'AGREE'; }
    else if (gt && gt.previousWallets.includes(best)) { historical++; outcome = 'HISTORICAL'; }
    else { mismatch++; outcome = 'MISMATCH'; }

    rows.push(`  ${outcome.padEnd(10)} @${handle.padEnd(16)} v2=${best.slice(0, 8)} gt=${(gt?.wallet || '?').slice(0, 8)}`);
    console.log(rows[rows.length - 1]);
  }

  const verifiable = agree + mismatch; // exclude historical + no-candidate from agreement
  console.log(`\nReplay summary:`);
  console.log(`  trade matched          : ${tradeMatched}`);
  console.log(`  ambiguous trade        : ${ambiguousTrade}`);
  console.log(`  no trade match         : ${noTrade}`);
  console.log(`  tx fetch errors        : ${txErrors}`);
  console.log(`  wallet attributed      : ${attributed}`);
  console.log(`    agree with GT        : ${agree}`);
  console.log(`    historical match     : ${historical}`);
  console.log(`    mismatch             : ${mismatch}`);
  console.log(`    no candidate/ambig   : ${noCandidate}`);
  console.log(`  new agreement rate     : ${verifiable > 0 ? ((agree / verifiable) * 100).toFixed(1) : 'n/a'}%  (agree/(agree+mismatch))`);
  console.log(`  new precision          : ${attributed > 0 ? ((agree / attributed) * 100).toFixed(1) : 'n/a'}%  (agree/attributed)`);
}

async function main() {
  await mongoose.connect(MONGO_URI);
  const db = mongoose.connection.db;

  const gtMap = await loadGroundTruthMap(db);
  console.log(`Ground truth identities (verified): ${gtMap.size}\n`);

  await part1(db, gtMap);

  if (replay) {
    await part2(db, gtMap);
  } else {
    console.log('\n(Skipping Part 2 — re-run with --replay --limit N to live-replay the V2 pipeline.)');
  }

  process.exit(0);
}

main().catch((e) => { console.error('Fatal:', e); process.exit(1); });
