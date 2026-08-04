/**
 * QUANT BACKTEST — Two-Gate System Sensitivity Analysis
 * Hardened edition: Mongoose models, micro-batches, RAM-safe.
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

// ─── Minimal schemas ──────────────────────────────────────────────────────────

const TokenS = new mongoose.Schema({
  mint: String, symbol: String, name: String, firstSeenAt: Date,
  marketcap: Number, liquidity: Number, holders: Number,
  alphaScore: Number, status: String, buyVelocity: Number,
  riskBreakdown: {
    buyerHHI: Number, creatorSells: Number, bundledSupply: Number,
    recycledDeployer: Number, fakeMomentum: Number, fakeLiquidity: Number,
  },
  metrics: [{ marketcap: Number, liquidity: Number, holders: Number, buyCount: Number, sellCount: Number }],
}, { strict: false, collection: 'tokens' });

const TradeS = new mongoose.Schema({
  mint: String, wallet: String, side: String, timestamp: Date,
}, { strict: false, collection: 'trades' });

const AlertS = new mongoose.Schema({
  tokenMint: String, alertType: String, createdAt: Date, telegramSent: Boolean,
}, { strict: false, collection: 'alerts' });

// ─── Types ────────────────────────────────────────────────────────────────────

interface TD {
  mint: string; symbol: string; firstSeenAt: Date; initialMc: number; peakMc: number; roi: number;
  hhi: number; creatorSells: number; bundledSupply: number; recycledDeployer: number; fakeMomentum: number;
  alphaScore: number; status: string; buyVelocity: number; holders: number; liquidity: number;
  tradeCount: number; sellCount: number; uniqueBuyers: number; wasAlerted: boolean; metricsCount: number;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const T0 = Date.now();
  console.log('📊 QUANT BACKTEST — Two-Gate System Sensitivity Analysis (Hardened)');
  console.log('═'.repeat(70));

  await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 10000, maxPoolSize: 5 });
  const Token = mongoose.model('Token', TokenS);
  const Trade = mongoose.model('Trade', TradeS);
  const Alert = mongoose.model('Alert', AlertS);

  // ── Fetch tokens in small batches ────────────────────────────────────────
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const BATCH = 200;
  const MAX = 2000;

  console.log(`\n🔍 Fetching up to ${MAX} tokens since ${cutoff.toISOString()}...`);

  let allTokens: TD[] = [];
  let skip = 0;

  while (allTokens.length < MAX) {
    try {
      const batch = await Token.find({
        firstSeenAt: { $gte: cutoff },
        'riskBreakdown.buyerHHI': { $exists: true },
        'metrics.0': { $exists: true },
      })
        .select('mint symbol firstSeenAt marketcap liquidity holders alphaScore status buyVelocity riskBreakdown metrics')
        .sort({ firstSeenAt: -1 })
        .skip(skip)
        .limit(BATCH)
        .lean()
        .maxTimeMS(10000);

      if (batch.length === 0) break;

      for (const d of batch) {
        const rb = d.riskBreakdown || {} as any;
        const metrics = d.metrics || [];
        const mcapVals = metrics.map((m: any) => m.marketcap || 0).filter((v: number) => v > 0);
        const initialMc = mcapVals[0] || (d as any).marketcap || 5000;
        const peakMc = Math.max(...mcapVals, (d as any).marketcap || 0);
        const roi = initialMc > 0 ? peakMc / initialMc : 0;

        allTokens.push({
          mint: (d as any).mint, symbol: (d as any).symbol || '???',
          firstSeenAt: new Date((d as any).firstSeenAt),
          initialMc, peakMc, roi,
          hhi: (rb as any).buyerHHI ?? 1, creatorSells: (rb as any).creatorSells ?? 0,
          bundledSupply: (rb as any).bundledSupply ?? 1, recycledDeployer: (rb as any).recycledDeployer ?? 1,
          fakeMomentum: (rb as any).fakeMomentum ?? 1,
          alphaScore: (d as any).alphaScore || 0, status: (d as any).status || '?',
          buyVelocity: (d as any).buyVelocity || 0, holders: (d as any).holders || 0,
          liquidity: (d as any).liquidity || 0,
          tradeCount: 0, sellCount: 0, uniqueBuyers: 0, wasAlerted: false, metricsCount: metrics.length,
        });
      }

      skip += BATCH;
      console.log(`   Fetched ${allTokens.length} tokens...`);
    } catch (e: any) {
      console.log(`   Batch failed at skip=${skip}: ${e.message}. Stopping.`);
      break;
    }
  }

  console.log(`   Total: ${allTokens.length} tokens with riskBreakdown + metrics.`);

  if (allTokens.length < 20) {
    console.log('   ⚠️  Insufficient data. The DB may not have enough tokens with both riskBreakdown AND metrics.');
    console.log('   Try running at a time with lower DB load, or increase the time window.');
    await mongoose.disconnect();
    process.exit(0);
  }

  // ── Batch trade stats ────────────────────────────────────────────────────
  console.log(`\n📊 Querying trade stats...`);
  const mints = allTokens.map(t => t.mint);
  const tradeMap = new Map<string, { tc: number; sc: number; ub: number }>();

  for (let i = 0; i < mints.length; i += 100) {
    const chunk = mints.slice(i, i + 100);
    try {
      const agg = await Trade.aggregate([
        { $match: { mint: { $in: chunk } } },
        { $group: { _id: '$mint', tc: { $sum: 1 }, sc: { $sum: { $cond: [{ $eq: ['$side', 'sell'] }, 1, 0] } }, bw: { $addToSet: { $cond: [{ $eq: ['$side', 'buy'] }, '$wallet', '$$REMOVE'] } } } },
        { $addFields: { ub: { $size: '$bw' } } },
        { $project: { bw: 0 } },
      ]).maxTimeMS(10000);
      for (const r of agg) tradeMap.set(r._id, { tc: r.tc || 0, sc: r.sc || 0, ub: r.ub || 0 });
    } catch {}
    if (i % 500 === 0 && i > 0) console.log(`   Trade progress: ${i}/${mints.length}...`);
  }

  for (const t of allTokens) {
    const s = tradeMap.get(t.mint);
    if (s) { t.tradeCount = s.tc; t.sellCount = s.sc; t.uniqueBuyers = s.ub; }
  }

  // ── Batch alerts ─────────────────────────────────────────────────────────
  console.log(`📢 Checking safe_early alerts...`);
  const alertedSet = new Set<string>();
  for (let i = 0; i < mints.length; i += 100) {
    const chunk = mints.slice(i, i + 100);
    try {
      const a = await Alert.find({ tokenMint: { $in: chunk }, alertType: 'safe_early' }).select('tokenMint').lean().maxTimeMS(5000);
      for (const x of a) alertedSet.add((x as any).tokenMint);
    } catch {}
  }
  for (const t of allTokens) t.wasAlerted = alertedSet.has(t.mint);

  // ── Classify ─────────────────────────────────────────────────────────────
  const W2 = allTokens.filter(t => t.roi >= 2);
  const W5 = allTokens.filter(t => t.roi >= 5);
  const W10 = allTokens.filter(t => t.roi >= 10);
  const L = allTokens.filter(t => t.roi < 2);

  console.log(`\n═`.repeat(70));
  console.log(`📊 DATASET SUMMARY`);
  console.log(`═`.repeat(70));
  console.log(`   Total: ${allTokens.length}  |  ≥2x: ${W2.length}  |  ≥5x: ${W5.length}  |  ≥10x: ${W10.length}  |  <2x: ${L.length}  |  Alerted: ${alertedSet.size}`);

  if (W2.length === 0) {
    console.log('\n   ⚠️  No winners (ROI >= 2x) found in dataset. Cannot run sensitivity analysis.');
    console.log('   The tokens in this sample may all be early-stage with insufficient price history.');
    await mongoose.disconnect();
    process.exit(0);
  }

  // ── SECTION 3: Per-filter rejection on top winners ───────────────────────
  console.log(`\n═`.repeat(70));
  console.log(`📋 TOP WINNERS — Filter Rejection Detail`);
  console.log(`═`.repeat(70));

  const topN = W2.sort((a, b) => b.roi - a.roi).slice(0, 20);
  console.log(`\n   ${'SYM'.padEnd(7)} ${'ROI'.padStart(5)} ${'HHI'.padStart(6)} ${'cSell'.padStart(5)} ${'buyers'.padStart(6)} ${'trades'.padStart(6)} ${'bundle'.padStart(6)} ${'REJECTED BY'}`);
  console.log(`   ${'─'.repeat(70)}`);

  for (const w of topN) {
    const flags: string[] = [];
    if (w.hhi >= 0.15) flags.push(`HHI=${w.hhi.toFixed(3)}`);
    if (w.creatorSells > 0) flags.push(`cSells=${w.creatorSells}`);
    if (w.bundledSupply >= 0.2) flags.push(`bundle=${w.bundledSupply.toFixed(2)}`);
    if (w.recycledDeployer > 0) flags.push(`deployer>0`);
    if (w.fakeMomentum >= 0.7) flags.push(`fakeMom=${w.fakeMomentum.toFixed(2)}`);
    if (w.tradeCount < 5) flags.push(`trades<5`);
    const rej = flags.length > 0 ? `❌ ${flags.join(', ')}` : '✅ WOULD PASS';
    console.log(`   ${w.symbol.slice(0,6).padEnd(7)} ${w.roi.toFixed(1).padStart(4)}x ${w.hhi.toFixed(3).padStart(6)} ${String(w.creatorSells).padStart(5)} ${String(w.uniqueBuyers).padStart(6)} ${String(w.tradeCount).padStart(6)} ${w.bundledSupply.toFixed(2).padStart(6)} ${rej}`);
  }

  // ── SECTION 4: Rejection matrix ──────────────────────────────────────────
  console.log(`\n═`.repeat(70));
  console.log(`📋 REJECTION MATRIX — % Winners vs Losers Eliminated Per Filter`);
  console.log(`═`.repeat(70));

  const filters = [
    { name: 'HHI >= 0.15',          fn: (t: TD) => t.hhi >= 0.15 },
    { name: 'creatorSells > 0',      fn: (t: TD) => t.creatorSells > 0 },
    { name: 'bundledSupply >= 0.2',  fn: (t: TD) => t.bundledSupply >= 0.2 },
    { name: 'recycledDeployer > 0',  fn: (t: TD) => t.recycledDeployer > 0 },
    { name: 'fakeMomentum >= 0.7',   fn: (t: TD) => t.fakeMomentum >= 0.7 },
    { name: 'tradeCount < 5',        fn: (t: TD) => t.tradeCount < 5 },
  ];

  console.log(`\n   ${'FILTER'.padEnd(24)} ${'%L(<2x)'.padStart(9)} ${'%W2(≥2x)'.padStart(9)} ${'%W5(≥5x)'.padStart(9)} ${'%W10(≥10x)'.padStart(9)}`);
  console.log(`   ${'─'.repeat(65)}`);

  for (const f of filters) {
    const eL = L.filter(f.fn).length;
    const e2 = W2.filter(f.fn).length;
    const e5 = W5.filter(f.fn).length;
    const e10 = W10.filter(f.fn).length;
    console.log(`   ${f.name.padEnd(24)} ${(L.length>0?eL/L.length*100:0).toFixed(1).padStart(8)}% ${(W2.length>0?e2/W2.length*100:0).toFixed(1).padStart(8)}% ${(W5.length>0?e5/W5.length*100:0).toFixed(1).padStart(8)}% ${(W10.length>0?e10/W10.length*100:0).toFixed(1).padStart(8)}%`);
  }

  // ── SECTION 5: HHI sweep ─────────────────────────────────────────────────
  console.log(`\n═`.repeat(70));
  console.log(`📋 HHI SENSITIVITY SWEEP (base: cSells==0, bundle<0.2, deployer==0, fMom<0.7, trades>=5, ROI≥2x)`);
  console.log(`═`.repeat(70));

  const base = (t: TD) => t.creatorSells === 0 && t.bundledSupply < 0.2 && t.recycledDeployer === 0 && t.fakeMomentum < 0.7 && t.tradeCount >= 5;

  const hhiVals = [0.15, 0.20, 0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90];
  console.log(`\n   ${'HHI<'.padStart(6)} ${'PREC%'.padStart(7)} ${'REC%'.padStart(6)} ${'F1%'.padStart(6)} ${'W_Caught'.padStart(8)} ${'W_Missed'.padStart(8)} ${'FP'.padStart(6)} ${'Passed'.padStart(6)}`);
  console.log(`   ${'─'.repeat(60)}`);

  let bestHhi = { f1: 0, hhi: 0, prec: 0, rec: 0 };
  for (const hhi of hhiVals) {
    const passes = (t: TD) => base(t) && t.hhi < hhi;
    const P = allTokens.filter(passes);
    const C = P.filter(t => t.roi >= 2);
    const FP = P.length - C.length;
    const prec = P.length > 0 ? C.length / P.length * 100 : 0;
    const rec = W2.length > 0 ? C.length / W2.length * 100 : 0;
    const f1 = prec + rec > 0 ? 2 * prec * rec / (prec + rec) : 0;
    console.log(`   ${String(hhi).padStart(5)} ${prec.toFixed(1).padStart(7)} ${rec.toFixed(1).padStart(6)} ${f1.toFixed(1).padStart(6)} ${String(C.length).padStart(8)} ${String(W2.length - C.length).padStart(8)} ${String(FP).padStart(6)} ${String(P.length).padStart(6)}`);
    if (f1 > bestHhi.f1) bestHhi = { f1, hhi, prec, rec };
  }
  console.log(`\n   🏆 Best HHI: <${bestHhi.hhi} (F1=${bestHhi.f1.toFixed(1)}%, Prec=${bestHhi.prec.toFixed(1)}%, Rec=${bestHhi.rec.toFixed(1)}%)`);

  // ── SECTION 6: uniqueBuyers sweep ────────────────────────────────────────
  console.log(`\n═`.repeat(70));
  console.log(`📋 UNIQUE BUYERS SWEEP`);
  console.log(`═`.repeat(70));

  const baseUb = (t: TD) => t.hhi < 0.15 && t.creatorSells === 0 && t.bundledSupply < 0.2 && t.recycledDeployer === 0 && t.fakeMomentum < 0.7 && t.tradeCount >= 5;
  const ubVals = [3, 4, 5, 6, 8, 10];

  console.log(`\n   ${'UB>='.padStart(5)} ${'PREC%'.padStart(7)} ${'REC%'.padStart(6)} ${'F1%'.padStart(6)} ${'W_Caught'.padStart(8)} ${'W_Missed'.padStart(8)} ${'FP'.padStart(6)} ${'Passed'.padStart(6)}`);
  console.log(`   ${'─'.repeat(55)}`);
  for (const ub of ubVals) {
    const P = allTokens.filter(t => baseUb(t) && t.uniqueBuyers >= ub);
    const C = P.filter(t => t.roi >= 2);
    const FP = P.length - C.length;
    const prec = P.length > 0 ? C.length / P.length * 100 : 0;
    const rec = W2.length > 0 ? C.length / W2.length * 100 : 0;
    const f1 = prec + rec > 0 ? 2 * prec * rec / (prec + rec) : 0;
    console.log(`   ${String(ub).padStart(5)} ${prec.toFixed(1).padStart(7)} ${rec.toFixed(1).padStart(6)} ${f1.toFixed(1).padStart(6)} ${String(C.length).padStart(8)} ${String(W2.length - C.length).padStart(8)} ${String(FP).padStart(6)} ${String(P.length).padStart(6)}`);
  }

  // ── SECTION 7: creatorSells sweep ────────────────────────────────────────
  console.log(`\n═`.repeat(70));
  console.log(`📋 creatorSells SWEEP`);
  console.log(`═`.repeat(70));

  const baseCs = (t: TD) => t.hhi < 0.15 && t.bundledSupply < 0.2 && t.recycledDeployer === 0 && t.fakeMomentum < 0.7 && t.tradeCount >= 5;
  const csVals = [0, 1, 2];

  console.log(`\n   ${'cSells<='.padStart(8)} ${'PREC%'.padStart(7)} ${'REC%'.padStart(6)} ${'F1%'.padStart(6)} ${'W_Caught'.padStart(8)} ${'W_Missed'.padStart(8)} ${'FP'.padStart(6)} ${'Passed'.padStart(6)}`);
  console.log(`   ${'─'.repeat(55)}`);
  for (const cs of csVals) {
    const P = allTokens.filter(t => baseCs(t) && t.creatorSells <= cs);
    const C = P.filter(t => t.roi >= 2);
    const FP = P.length - C.length;
    const prec = P.length > 0 ? C.length / P.length * 100 : 0;
    const rec = W2.length > 0 ? C.length / W2.length * 100 : 0;
    const f1 = prec + rec > 0 ? 2 * prec * rec / (prec + rec) : 0;
    console.log(`   ${String(cs).padStart(8)} ${prec.toFixed(1).padStart(7)} ${rec.toFixed(1).padStart(6)} ${f1.toFixed(1).padStart(6)} ${String(C.length).padStart(8)} ${String(W2.length - C.length).padStart(8)} ${String(FP).padStart(6)} ${String(P.length).padStart(6)}`);
  }

  // ── SECTION 9: Optimal combo search ──────────────────────────────────────
  console.log(`\n═`.repeat(70));
  console.log(`📋 OPTIMAL COMBINATION SEARCH`);
  console.log(`═`.repeat(70));

  const commonF = (t: TD) => t.recycledDeployer === 0 && t.fakeMomentum < 0.7 && t.tradeCount >= 5;
  const combos: { hhi: number; ub: number; cs: number; bundle: number; prec: number; rec: number; f1: number; caught: number; fp: number; passed: number }[] = [];

  for (const hhi of [0.15, 0.20, 0.30, 0.40, 0.50]) {
    for (const ub of [3, 4, 5, 6, 8]) {
      for (const cs of [0, 1]) {
        for (const bundle of [0.2, 0.3, 0.4]) {
          const P = allTokens.filter(t => commonF(t) && t.hhi < hhi && t.uniqueBuyers >= ub && t.creatorSells <= cs && t.bundledSupply < bundle);
          const C = P.filter(t => t.roi >= 2);
          const FP = P.length - C.length;
          const prec = P.length > 0 ? C.length / P.length * 100 : 0;
          const rec = W2.length > 0 ? C.length / W2.length * 100 : 0;
          const f1 = prec + rec > 0 ? 2 * prec * rec / (prec + rec) : 0;
          combos.push({ hhi, ub, cs, bundle, prec, rec, f1, caught: C.length, fp: FP, passed: P.length });
        }
      }
    }
  }

  combos.sort((a, b) => b.f1 - a.f1);
  console.log(`\n   Top 10 by F1:\n`);
  console.log(`   ${'HHI'.padStart(5)} ${'UB'.padStart(3)} ${'cS'.padStart(3)} ${'bnd'.padStart(4)} ${'PREC%'.padStart(7)} ${'REC%'.padStart(6)} ${'F1%'.padStart(6)} ${'Caught'.padStart(6)} ${'FP'.padStart(5)} ${'Passed'.padStart(6)}`);
  console.log(`   ${'─'.repeat(55)}`);
  for (const c of combos.slice(0, 10)) {
    console.log(`   ${String(c.hhi).padStart(5)} ${String(c.ub).padStart(3)} ${String(c.cs).padStart(3)} ${c.bundle.toFixed(1).padStart(4)} ${c.prec.toFixed(1).padStart(7)} ${c.rec.toFixed(1).padStart(6)} ${c.f1.toFixed(1).padStart(6)} ${String(c.caught).padStart(6)} ${String(c.fp).padStart(5)} ${String(c.passed).padStart(6)}`);
  }

  // ── SECTION 10: Distributions ────────────────────────────────────────────
  console.log(`\n═`.repeat(70));
  console.log(`📋 DISTRIBUTIONS — Winners(≥2x) vs Losers(<2x)`);
  console.log(`═`.repeat(70));

  console.log(`\n   HHI:`);
  for (const [lo, hi] of [[0, 0.1], [0.1, 0.2], [0.2, 0.3], [0.3, 0.5], [0.5, 0.7], [0.7, 0.9], [0.9, 1.01]] as [number,number][]) {
    const w = W2.filter(t => t.hhi >= lo && t.hhi < hi).length;
    const l = L.filter(t => t.hhi >= lo && t.hhi < hi).length;
    console.log(`   [${lo.toFixed(1)}-${hi.toFixed(1)})  Win:${String(w).padStart(4)} (${(W2.length>0?w/W2.length*100:0).toFixed(1)}%)  Loss:${String(l).padStart(5)} (${(L.length>0?l/L.length*100:0).toFixed(1)}%)`);
  }

  console.log(`\n   uniqueBuyers:`);
  for (const [lo, hi] of [[0, 3], [3, 5], [5, 8], [8, 10], [10, 15], [15, 1000]] as [number,number][]) {
    const w = W2.filter(t => t.uniqueBuyers >= lo && t.uniqueBuyers < hi).length;
    const l = L.filter(t => t.uniqueBuyers >= lo && t.uniqueBuyers < hi).length;
    console.log(`   [${lo}-${hi})  Win:${String(w).padStart(4)} (${(W2.length>0?w/W2.length*100:0).toFixed(1)}%)  Loss:${String(l).padStart(5)} (${(L.length>0?l/L.length*100:0).toFixed(1)}%)`);
  }

  console.log(`\n   creatorSells:`);
  for (const [lo, hi] of [[0, 1], [1, 2], [2, 5], [5, 1000]] as [number,number][]) {
    const w = W2.filter(t => t.creatorSells >= lo && t.creatorSells < hi).length;
    const l = L.filter(t => t.creatorSells >= lo && t.creatorSells < hi).length;
    console.log(`   [${lo}-${hi})  Win:${String(w).padStart(4)} (${(W2.length>0?w/W2.length*100:0).toFixed(1)}%)  Loss:${String(l).padStart(5)} (${(L.length>0?l/L.length*100:0).toFixed(1)}%)`);
  }

  // ── Final ────────────────────────────────────────────────────────────────
  const elapsed = ((Date.now() - T0) / 1000).toFixed(1);
  console.log(`\n═`.repeat(70));
  console.log(`✅ Completed in ${elapsed}s.  Dataset: ${allTokens.length} tokens | ${W2.length}W(2x) | ${W5.length}W(5x) | ${W10.length}W(10x) | ${alertedSet.size} alerted`);
  console.log(`═`.repeat(70));

  await mongoose.disconnect();
}

main().catch(e => { console.error('❌', e); process.exit(1); });
