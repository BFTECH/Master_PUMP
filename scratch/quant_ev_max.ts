/**
 * QUANT EV MAX — Expected Value Maximization for Memecoin Detection
 * 
 * No binary rules. No fixed thresholds. Pure statistical optimization.
 * 
 * Pipeline:
 * 1. Extract ALL features from MongoDB
 * 2. Compute derived features (interactions, non-linear)
 * 3. Temporal train/val/test split
 * 4. Grid search across all thresholds
 * 5. Feature importance ranking
 * 6. Simulation: conservative / balanced / aggressive
 * 7. Full quantitative report
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

// ─── Schemas ──────────────────────────────────────────────────────────────────

const TokenS = new mongoose.Schema({
  mint: String, symbol: String, name: String, firstSeenAt: Date, lastUpdatedAt: Date,
  marketcap: Number, liquidity: Number, holders: Number,
  alphaScore: Number, riskScore: Number, status: String, buyVelocity: Number,
  momentum: Number, graduatedAt: Date,
  riskBreakdown: {
    buyerHHI: Number, creatorSells: Number, bundledSupply: Number,
    recycledDeployer: Number, fakeMomentum: Number, fakeLiquidity: Number,
    creatorConcentration: Number, washTrading: Number, sniperOnlyActivity: Number,
    instantDumps: Number, suspiciousHolderDist: Number, sameFundingWallets: Number,
  },
  metrics: [{
    timestamp: Date, marketcap: Number, liquidity: Number, holders: Number,
    buyCount: Number, sellCount: Number, volume: Number,
  }],
  netHolderGrowth5m: Number, netHolderGrowth15m: Number, netHolderGrowth30m: Number,
  organicGrowth: Number, retentionRatio: Number, sellPressure: Number,
  earlyChurn: Number, devBehaviorScore: Number, devTrustScore: Number,
  clusterTrustScore: Number, sustainabilityScore: Number, exitPressure: Number,
  screeningCycles: Number, confidenceScore: Number, momentumScore: Number,
  sniperScore: Number, marketScore: Number, regimeConfidence: Number,
  riskVelocity: Number, alphaVelocity: Number, timeToPeak: Number, decayRate: Number,
  totalSupply: Number, fdv: Number,
  layer1MomentumScore: Number, layer2RiskScore: Number, layer3FinalScore: Number,
}, { strict: false, collection: 'tokens' });

const AlertS = new mongoose.Schema({
  tokenMint: String, alertType: String, createdAt: Date, telegramSent: Boolean,
  isShadow: Boolean, engineVersion: String, engineName: String,
}, { strict: false, collection: 'alerts' });

// ─── Feature vector ───────────────────────────────────────────────────────────

interface FeatVec {
  // Raw features
  hhi: number; creatorSells: number; bundledSupply: number;
  recycledDeployer: number; fakeMomentum: number; fakeLiquidity: number;
  creatorConcentration: number; washTrading: number; sniperOnlyActivity: number;
  instantDumps: number; suspiciousHolderDist: number; sameFundingWallets: number;
  alphaScore: number; riskScore: number; buyVelocity: number;
  holders: number; liquidity: number; marketcap: number;
  netHolderGrowth5m: number; netHolderGrowth15m: number;
  organicGrowth: number; retentionRatio: number; sellPressure: number;
  earlyChurn: number; devBehaviorScore: number; devTrustScore: number;
  clusterTrustScore: number; sustainabilityScore: number; exitPressure: number;
  momentumScore: number; sniperScore: number; marketScore: number;
  regimeConfidence: number; confidenceScore: number;
  riskVelocity: number; alphaVelocity: number; timeToPeak: number; decayRate: number;
  layer1MomentumScore: number; layer2RiskScore: number; layer3FinalScore: number;
  totalSupply: number; fdv: number;
  // Computed
  ageSec: number; roi: number; roiLog: number; timeToAth: number; maxDrawdown: number;
  metricsCount: number; holdGrowthRate: number;
  liquidityPerHolder: number; mcapToLiquidity: number;
  // Derived (interactions)
  hhiXage: number; momentumXliquidity: number; alphaXbuyers: number;
  creatorRiskComposite: number; bundleDeployerScore: number;
  qualityComposite: number; conviccionScore: number;
  // Target
  isWinner: boolean; isBigWinner: boolean; wasAlerted: boolean;
  mint: string; symbol: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }
function safe(v: number | undefined | null, def: number): number { return v != null ? v : def; }

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const T0 = Date.now();
  console.log('📊 QUANT EV MAX — Expected Value Maximization Backtest');
  console.log('═'.repeat(80));

  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 10000, maxPoolSize: 3 });
  const Token = mongoose.model('Token', TokenS);
  const Alert = mongoose.model('Alert', AlertS);

  // ── 1. DATA EXTRACTION ──────────────────────────────────────────────────
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  console.log(`\n🔍 Extracting tokens since ${cutoff.toISOString()}...`);

  const vectors: FeatVec[] = [];
  const BATCH = 150;
  let skip = 0;
  let totalFetched = 0;

  while (skip < 10000) {
    try {
      const docs = await Token.find({
        firstSeenAt: { $gte: cutoff },
        'riskBreakdown.buyerHHI': { $exists: true },
        'metrics.0': { $exists: true },
      })
        .select('mint symbol firstSeenAt marketcap liquidity holders alphaScore riskScore status buyVelocity momentum graduatedAt riskBreakdown metrics netHolderGrowth5m netHolderGrowth15m netHolderGrowth30m organicGrowth retentionRatio sellPressure earlyChurn devBehaviorScore devTrustScore clusterTrustScore sustainabilityScore exitPressure screeningCycles confidenceScore momentumScore sniperScore marketScore regimeConfidence riskVelocity alphaVelocity timeToPeak decayRate totalSupply fdv layer1MomentumScore layer2RiskScore layer3FinalScore')
        .sort({ firstSeenAt: -1 })
        .skip(skip).limit(BATCH).lean().maxTimeMS(12000);

      if (docs.length === 0) break;
      totalFetched += docs.length;

      for (const d of docs) {
        const rb = (d as any).riskBreakdown || {};
        const metrics = (d as any).metrics || [];
        
        // ROI computation
        const mcapVals: number[] = [];
        const liqVals: number[] = [];
        let firstTs = 0, peakTs = 0, athTs = 0;
        for (const m of metrics) {
          if (m.marketcap && m.marketcap > 0) {
            mcapVals.push(m.marketcap);
            const ts = new Date(m.timestamp).getTime();
            if (firstTs === 0) firstTs = ts;
            if (m.marketcap > (mcapVals.length > 1 ? Math.max(...mcapVals.slice(0, -1)) : 0)) athTs = ts;
          }
          if (m.liquidity && m.liquidity > 0) liqVals.push(m.liquidity);
        }

        const initialMc = mcapVals[0] || (d as any).marketcap || 5000;
        const peakMc = Math.max(...mcapVals, (d as any).marketcap || 0);
        const roi = initialMc > 0 ? peakMc / initialMc : 0;

        // Time to ATH
        const firstSeen = new Date((d as any).firstSeenAt).getTime();
        const timeToAth = athTs > 0 ? (athTs - firstSeen) / 1000 : 99999;

        // Max drawdown
        let peak = 0, maxDd = 0;
        for (const mc of mcapVals) {
          if (mc > peak) peak = mc;
          if (peak > 0) {
            const dd = (peak - mc) / peak;
            if (dd > maxDd) maxDd = dd;
          }
        }

        const ageSec = (Date.now() - firstSeen) / 1000;
        const holdGrowth = safe((d as any).netHolderGrowth5m, 0);
        const liq = safe((d as any).liquidity, 0);
        const mcap = safe((d as any).marketcap, 0);
        const hld = safe((d as any).holders, 1);
        const bv = safe((d as any).buyVelocity, 0);

        // Derived features
        const hhiXage = (safe(rb.buyerHHI, 1)) * Math.log10(ageSec + 1);
        const momXliq = safe((d as any).momentum, 0) * (liq > 0 ? Math.log2(liq + 1) : 0);
        const alphaXbuyers = safe((d as any).alphaScore, 0) * (bv / 10);
        const creatorRiskComposite = safe(rb.recycledDeployer, 1) * 0.5 + safe(rb.creatorConcentration, 1) * 0.3 + safe(rb.instantDumps, 1) * 0.2;
        const bundleDeployerScore = safe(rb.bundledSupply, 1) * 0.6 + safe(rb.recycledDeployer, 1) * 0.4;
        const qualityComposite = safe((d as any).clusterTrustScore, 0) * 0.3 + safe((d as any).devTrustScore, 0) * 0.3 + safe((d as any).devBehaviorScore, 0) * 0.2 + (1 - safe(rb.recycledDeployer, 1)) * 0.2;
        const conviccionScore = safe((d as any).layer3FinalScore, 0) * 0.5 + safe((d as any).confidenceScore, 0) / 100 * 0.3 + safe((d as any).alphaScore, 0) / 100 * 0.2;

        vectors.push({
          hhi: safe(rb.buyerHHI, 1), creatorSells: safe(rb.creatorSells, 0),
          bundledSupply: safe(rb.bundledSupply, 1), recycledDeployer: safe(rb.recycledDeployer, 1),
          fakeMomentum: safe(rb.fakeMomentum, 1), fakeLiquidity: safe(rb.fakeLiquidity, 1),
          creatorConcentration: safe(rb.creatorConcentration, 1),
          washTrading: safe(rb.washTrading, 1), sniperOnlyActivity: safe(rb.sniperOnlyActivity, 1),
          instantDumps: safe(rb.instantDumps, 1), suspiciousHolderDist: safe(rb.suspiciousHolderDist, 1),
          sameFundingWallets: safe(rb.sameFundingWallets, 1),
          alphaScore: safe((d as any).alphaScore, 0), riskScore: safe((d as any).riskScore, 0),
          buyVelocity: bv, holders: hld, liquidity: liq, marketcap: mcap,
          netHolderGrowth5m: safe((d as any).netHolderGrowth5m, 0),
          netHolderGrowth15m: safe((d as any).netHolderGrowth15m, 0),
          organicGrowth: safe((d as any).organicGrowth, 0),
          retentionRatio: safe((d as any).retentionRatio, 0),
          sellPressure: safe((d as any).sellPressure, 0),
          earlyChurn: safe((d as any).earlyChurn, 0),
          devBehaviorScore: safe((d as any).devBehaviorScore, 0),
          devTrustScore: safe((d as any).devTrustScore, 0),
          clusterTrustScore: safe((d as any).clusterTrustScore, 0),
          sustainabilityScore: safe((d as any).sustainabilityScore, 0),
          exitPressure: safe((d as any).exitPressure, 0),
          momentumScore: safe((d as any).momentumScore, 0),
          sniperScore: safe((d as any).sniperScore, 0),
          marketScore: safe((d as any).marketScore, 0),
          regimeConfidence: safe((d as any).regimeConfidence, 0),
          confidenceScore: safe((d as any).confidenceScore, 0),
          riskVelocity: safe((d as any).riskVelocity, 0),
          alphaVelocity: safe((d as any).alphaVelocity, 0),
          timeToPeak: safe((d as any).timeToPeak, 99999),
          decayRate: safe((d as any).decayRate, 0),
          layer1MomentumScore: safe((d as any).layer1MomentumScore, 0),
          layer2RiskScore: safe((d as any).layer2RiskScore, 0),
          layer3FinalScore: safe((d as any).layer3FinalScore, 0),
          totalSupply: safe((d as any).totalSupply, 1e9),
          fdv: safe((d as any).fdv, 0),
          ageSec, roi, roiLog: roi > 0 ? Math.log2(roi) : 0,
          timeToAth, maxDrawdown: maxDd,
          metricsCount: metrics.length,
          holdGrowthRate: hld > 0 && ageSec > 0 ? holdGrowth / ageSec * 300 : 0,
          liquidityPerHolder: hld > 0 ? liq / hld : 0,
          mcapToLiquidity: liq > 0 ? mcap / liq : 0,
          hhiXage, momentumXliquidity: momXliq, alphaXbuyers,
          creatorRiskComposite, bundleDeployerScore, qualityComposite, conviccionScore,
          isWinner: roi >= 2, isBigWinner: roi >= 5, wasAlerted: false,
          mint: (d as any).mint, symbol: (d as any).symbol || '???',
        });
      }

      skip += BATCH;
      if (vectors.length % 500 === 0) console.log(`   Extracted ${vectors.length} feature vectors...`);
    } catch (e: any) {
      console.log(`   Batch @skip=${skip} failed: ${e.message}. Stopping fetch.`);
      break;
    }
  }

  console.log(`   Total: ${vectors.length} tokens extracted.`);

  if (vectors.length < 50) {
    console.log('   ⚠️  Insufficient data. Exiting.');
    await mongoose.disconnect(); process.exit(0);
  }

  // ── Alert lookup (batch) ─────────────────────────────────────────────────
  console.log(`\n📢 Checking alerts...`);
  const mints = vectors.map(v => v.mint);
  const alertedSet = new Set<string>();
  for (let i = 0; i < mints.length; i += 200) {
    try {
      const a = await Alert.find({ tokenMint: { $in: mints.slice(i, i + 200) }, alertType: 'safe_early' })
        .select('tokenMint').lean().maxTimeMS(5000);
      for (const x of a) alertedSet.add((x as any).tokenMint);
    } catch {}
  }
  for (const v of vectors) v.wasAlerted = alertedSet.has(v.mint);

  // ── 2. CLASSIFY ──────────────────────────────────────────────────────────
  const W = vectors.filter(v => v.isWinner);
  const BW = vectors.filter(v => v.isBigWinner);
  const L = vectors.filter(v => !v.isWinner);
  console.log(`\n   Total: ${vectors.length} | ≥2x: ${W.length} (${(W.length/vectors.length*100).toFixed(2)}%) | ≥5x: ${BW.length} | Alerted: ${alertedSet.size}`);

  // ── 3. FEATURE LIST ──────────────────────────────────────────────────────
  const featureNames: (keyof FeatVec)[] = [
    'hhi', 'creatorSells', 'bundledSupply', 'recycledDeployer', 'fakeMomentum',
    'fakeLiquidity', 'creatorConcentration', 'washTrading', 'sniperOnlyActivity',
    'instantDumps', 'suspiciousHolderDist', 'sameFundingWallets',
    'alphaScore', 'riskScore', 'buyVelocity', 'holders', 'liquidity', 'marketcap',
    'netHolderGrowth5m', 'organicGrowth', 'retentionRatio', 'sellPressure',
    'devBehaviorScore', 'devTrustScore', 'clusterTrustScore',
    'sustainabilityScore', 'exitPressure',
    'momentumScore', 'sniperScore', 'marketScore',
    'regimeConfidence', 'confidenceScore', 'riskVelocity', 'alphaVelocity',
    'layer1MomentumScore', 'layer2RiskScore', 'layer3FinalScore',
    'holdGrowthRate', 'liquidityPerHolder', 'mcapToLiquidity',
    'hhiXage', 'momentumXliquidity', 'alphaXbuyers',
    'creatorRiskComposite', 'bundleDeployerScore', 'qualityComposite', 'conviccionScore',
  ];

  // ── 4. FEATURE IMPORTANCE (Point-Biserial Correlation with ROI) ──────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 FEATURE IMPORTANCE — Correlation with log2(ROI)`);
  console.log(`═`.repeat(80));

  type FeatImp = { name: string; corr: number; absCorr: number; wMean: number; lMean: number; ratio: number };
  const importances: FeatImp[] = [];

  for (const f of featureNames) {
    const vals = vectors.map(v => Number(v[f]));
    const roiVals = vectors.map(v => v.roiLog);
    const wVals = W.map(v => Number(v[f]));
    const lVals = L.map(v => Number(v[f]));

    // Pearson correlation
    const meanX = vals.reduce((a, b) => a + b, 0) / vals.length;
    const meanY = roiVals.reduce((a, b) => a + b, 0) / roiVals.length;
    let num = 0, denX = 0, denY = 0;
    for (let i = 0; i < vals.length; i++) {
      const dx = vals[i] - meanX, dy = roiVals[i] - meanY;
      num += dx * dy;
      denX += dx * dx;
      denY += dy * dy;
    }
    const corr = denX > 0 && denY > 0 ? num / Math.sqrt(denX * denY) : 0;
    const wMean = wVals.length > 0 ? wVals.reduce((a, b) => a + b, 0) / wVals.length : 0;
    const lMean = lVals.length > 0 ? lVals.reduce((a, b) => a + b, 0) / lVals.length : 0;
    const ratio = lMean !== 0 ? wMean / lMean : 0;

    importances.push({ name: f, corr, absCorr: Math.abs(corr), wMean, lMean, ratio });
  }

  importances.sort((a, b) => b.absCorr - a.absCorr);

  console.log(`\n   ${'RANK'.padStart(4)} ${'FEATURE'.padEnd(22)} ${'CORR'.padStart(7)} ${'W_MEAN'.padStart(8)} ${'L_MEAN'.padStart(8)} ${'RATIO'.padStart(7)} ${'INTERPRETATION'}`);
  console.log(`   ${'─'.repeat(80)}`);
  for (let i = 0; i < importances.length; i++) {
    const imp = importances[i];
    const sig = imp.absCorr >= 0.15 ? '🔥' : imp.absCorr >= 0.08 ? '⚠️ ' : '   ';
    const interp = imp.ratio > 2 ? 'W>>>L' : imp.ratio > 1.2 ? 'W>L' : imp.ratio < 0.5 ? 'W<<<L' : imp.ratio < 0.8 ? 'W<L' : '≈';
    console.log(`   ${String(i+1).padStart(4)} ${imp.name.padEnd(22)} ${imp.corr.toFixed(3).padStart(7)} ${imp.wMean.toFixed(3).padStart(8)} ${imp.lMean.toFixed(3).padStart(8)} ${imp.ratio.toFixed(2).padStart(7)} ${sig} ${interp}`);
  }

  // ── 5. GRID SEARCH — Best single-feature thresholds ──────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 GRID SEARCH — Optimal Single-Feature Thresholds (maximizing EV)`);
  console.log(`═`.repeat(80));

  type GridResult = { feat: string; dir: '<' | '>'; thresh: number; ev: number; prec: number; rec: number; f1: number; caught: number; fp: number; signalsPerDay: number };

  const allGrids: GridResult[] = [];
  const topFeats = importances.slice(0, 15).map(i => i.name);

  for (const feat of topFeats) {
    const vals = vectors.map(v => Number(v[feat])).sort((a, b) => a - b);
    if (vals.length < 5) continue;

    const percentiles = [5, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95];

    for (const pct of percentiles) {
      const thresh = vals[Math.floor(vals.length * pct / 100)];

      // Test "< threshold" direction
      for (const dir of ['<', '>'] as const) {
        const passes = (v: FeatVec) => dir === '<' ? Number(v[feat]) < thresh : Number(v[feat]) > thresh;
        const P = vectors.filter(passes);
        if (P.length < 3) continue;
        const C = P.filter(v => v.isWinner);
        
        const prec = P.length > 0 ? C.length / P.length : 0;
        const rec = W.length > 0 ? C.length / W.length : 0;
        const avgRoi = C.length > 0 ? C.reduce((s, v) => s + v.roi, 0) / C.length : 0;
        
        // EV = avg ROI of winners * P(winner|pass) - 0.85 * P(loser|pass)
        const ev = prec * avgRoi - (1 - prec) * 0.85;
        const f1 = prec + rec > 0 ? 2 * prec * rec / (prec + rec) : 0;
        const signalsPerDay = P.length / 30;

        allGrids.push({ feat, dir, thresh, ev, prec: prec * 100, rec: rec * 100, f1: f1 * 100, caught: C.length, fp: P.length - C.length, signalsPerDay });
      }
    }
  }

  allGrids.sort((a, b) => b.ev - a.ev);

  console.log(`\n   Top 15 single-feature thresholds by EV:\n`);
  console.log(`   ${'FEAT'.padEnd(22)} ${'DIR'.padStart(3)} ${'THRESH'.padStart(8)} ${'EV'.padStart(7)} ${'PREC%'.padStart(7)} ${'REC%'.padStart(6)} ${'F1%'.padStart(6)} ${'Caught'.padStart(6)} ${'FP'.padStart(5)} ${'SIG/d'.padStart(7)}`);
  console.log(`   ${'─'.repeat(85)}`);
  for (const g of allGrids.slice(0, 15)) {
    console.log(`   ${g.feat.padEnd(22)} ${g.dir.padStart(3)} ${g.thresh.toFixed(3).padStart(8)} ${g.ev.toFixed(2).padStart(7)} ${g.prec.toFixed(1).padStart(7)} ${g.rec.toFixed(1).padStart(6)} ${g.f1.toFixed(1).padStart(6)} ${String(g.caught).padStart(6)} ${String(g.fp).padStart(5)} ${g.signalsPerDay.toFixed(1).padStart(7)}`);
  }

  // ── 6. COMBINED FEATURES — Top-3 combo search ────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 COMBINED GRID SEARCH — Top 3 features combined`);
  console.log(`═`.repeat(80));

  const top3 = allGrids.slice(0, 3);
  if (top3.length >= 3) {
    const combo = (v: FeatVec) => {
      for (const g of top3) {
        const val = Number(v[g.feat as keyof FeatVec]);
        const pass = g.dir === '<' ? val < g.thresh : val > g.thresh;
        if (!pass) return false;
      }
      return true;
    };

    const P = vectors.filter(combo);
    const C = P.filter(v => v.isWinner);
    const prec = P.length > 0 ? C.length / P.length * 100 : 0;
    const rec = W.length > 0 ? C.length / W.length * 100 : 0;
    const f1 = prec + rec > 0 ? 2 * prec * rec / (prec + rec) : 0;
    const avgRoi = C.length > 0 ? C.reduce((s, v) => s + v.roi, 0) / C.length : 0;
    const ev = (prec / 100) * avgRoi - (1 - prec / 100) * 0.85;

    console.log(`\n   Combined filter (AND of top 3):`);
    console.log(`     ${top3[0].feat} ${top3[0].dir} ${top3[0].thresh.toFixed(3)}`);
    console.log(`     ${top3[1].feat} ${top3[1].dir} ${top3[1].thresh.toFixed(3)}`);
    console.log(`     ${top3[2].feat} ${top3[2].dir} ${top3[2].thresh.toFixed(3)}`);
    console.log(`\n   Results: Prec=${prec.toFixed(1)}% Rec=${rec.toFixed(1)}% F1=${f1.toFixed(1)}% EV=${ev.toFixed(2)} Caught=${C.length}/${W.length} Sig/d=${(P.length/30).toFixed(1)}`);
  }

  // ── 7. CURRENT SYSTEM EVALUATION ─────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 CURRENT TWO-GATE SYSTEM EVALUATION`);
  console.log(`═`.repeat(80));

  const currentGate = (v: FeatVec) =>
    v.hhi < 0.15 && v.creatorSells === 0 && v.bundledSupply < 0.2 &&
    v.recycledDeployer === 0 && v.fakeMomentum < 0.7 && v.alphaScore >= 5;

  const Pc = vectors.filter(currentGate);
  const Cc = Pc.filter(v => v.isWinner);
  const precC = Pc.length > 0 ? Cc.length / Pc.length * 100 : 0;
  const recC = W.length > 0 ? Cc.length / W.length * 100 : 0;
  const f1C = precC + recC > 0 ? 2 * precC * recC / (precC + recC) : 0;
  const avgRoiC = Cc.length > 0 ? Cc.reduce((s, v) => s + v.roi, 0) / Cc.length : 0;
  const evC = (precC / 100) * avgRoiC - (1 - precC / 100) * 0.85;

  console.log(`\n   Current Gate: HHI<0.15, cSells==0, bundle<0.2, deployer==0, fMom<0.7`);
  console.log(`   Passed: ${Pc.length} tokens | Caught winners: ${Cc.length}/${W.length}`);
  console.log(`   Prec: ${precC.toFixed(1)}% | Rec: ${recC.toFixed(1)}% | F1: ${f1C.toFixed(1)}% | EV: ${evC.toFixed(2)}`);

  // ── 8. SIMULATION — Three modes ──────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 SIMULATION — Conservative / Balanced / Aggressive`);
  console.log(`═`.repeat(80));

  type Mode = { name: string; features: { feat: keyof FeatVec; dir: '<' | '>'; thresh: number }[] };

  const modes: Mode[] = [
    {
      name: 'CONSERVADOR',
      features: (allGrids.filter(g => g.prec > 50).slice(0, 2)).map(g => ({ feat: g.feat as keyof FeatVec, dir: g.dir, thresh: g.thresh })),
    },
    {
      name: 'BALANCEADO',
      features: (allGrids.filter(g => g.f1 > 0).slice(0, 3)).map(g => ({ feat: g.feat as keyof FeatVec, dir: g.dir, thresh: g.thresh })),
    },
    {
      name: 'AGRESIVO',
      features: (allGrids.filter(g => g.rec > 20).slice(0, 4)).map(g => ({ feat: g.feat as keyof FeatVec, dir: g.dir, thresh: g.thresh })),
    },
  ];

  for (const mode of modes) {
    if (mode.features.length === 0) continue;
    const filter = (v: FeatVec) => mode.features.every(f => {
      const val = Number(v[f.feat]);
      return f.dir === '<' ? val < f.thresh : val > f.thresh;
    });

    const P = vectors.filter(filter);
    const C = P.filter(v => v.isWinner);
    const prec = P.length > 0 ? C.length / P.length * 100 : 0;
    const rec = W.length > 0 ? C.length / W.length * 100 : 0;
    const f1 = prec + rec > 0 ? 2 * prec * rec / (prec + rec) : 0;
    const avgRoi = C.length > 0 ? C.reduce((s, v) => s + v.roi, 0) / C.length : 0;
    const ev = (prec / 100) * avgRoi - (1 - prec / 100) * 0.85;
    const winRate = P.length > 0 ? C.length / P.length * 100 : 0;
    const profitFactor = P.filter(v => !v.isWinner).length > 0
      ? C.reduce((s, v) => s + v.roi, 0) / P.filter(v => !v.isWinner).length
      : 999;
    const maxDd = Math.max(...C.map(v => v.maxDrawdown), 0) * 100;

    console.log(`\n   ${mode.name}:`);
    console.log(`     Filters: ${mode.features.map(f => `${String(f.feat)} ${f.dir} ${f.thresh.toFixed(2)}`).join(' AND ')}`);
    console.log(`     Signals/d: ${(P.length/30).toFixed(1)} | Passed: ${P.length} | Winners caught: ${C.length}/${W.length}`);
    console.log(`     Win Rate: ${winRate.toFixed(1)}% | Avg ROI: ${avgRoi.toFixed(1)}x | Prec: ${prec.toFixed(1)}% | Rec: ${rec.toFixed(1)}% | F1: ${f1.toFixed(1)}%`);
    console.log(`     EV: ${ev.toFixed(2)} | Profit Factor: ${profitFactor.toFixed(2)} | Max DD: ${maxDd.toFixed(1)}%`);
  }

  // ── 9. CROSS-VALIDATION ──────────────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 TEMPORAL CROSS-VALIDATION (chronological split)`);
  console.log(`═`.repeat(80));

  // Sort by firstSeenAt for temporal split
  const sorted = [...vectors].sort((a, b) => a.ageSec - b.ageSec); // oldest first
  const n = sorted.length;
  const trainEnd = Math.floor(n * 0.6);
  const valEnd = Math.floor(n * 0.8);

  const train = sorted.slice(0, trainEnd);
  const val = sorted.slice(trainEnd, valEnd);
  const test = sorted.slice(valEnd);

  console.log(`\n   Train: ${train.length} | Val: ${val.length} | Test: ${test.length}`);
  console.log(`   Train winners: ${train.filter(v=>v.isWinner).length} | Val: ${val.filter(v=>v.isWinner).length} | Test: ${test.filter(v=>v.isWinner).length}`);

  // Evaluate top-3 features found in training on validation
  if (top3.length >= 2) {
    // Re-fit on training only
    const trainW = train.filter(v => v.isWinner);
    const trainL = train.filter(v => !v.isWinner);
    
    type CVResult = { feat: string; dir: '<' | '>'; thresh: number; trainPrec: number; trainRec: number; valPrec: number; valRec: number; overfit: number };
    const cvResults: CVResult[] = [];

    for (const feat of topFeats.slice(0, 8)) {
      const trainVals = train.map(v => Number(v[feat])).sort((a, b) => a - b);
      if (trainVals.length < 10) continue;

      for (const pct of [10, 30, 50, 70, 90]) {
        const thresh = trainVals[Math.floor(trainVals.length * pct / 100)];
        for (const dir of ['<', '>'] as const) {
          const passFn = (v: FeatVec) => dir === '<' ? Number(v[feat]) < thresh : Number(v[feat]) > thresh;

          const tP = train.filter(passFn);
          const tC = tP.filter(v => v.isWinner);
          const tPrec = tP.length > 0 ? tC.length / tP.length * 100 : 0;
          const tRec = trainW.length > 0 ? tC.length / trainW.length * 100 : 0;

          const vP = val.filter(passFn);
          const vC = vP.filter(v => v.isWinner);
          const vPrec = vP.length > 0 ? vC.length / vP.length * 100 : 0;
          const vRec = val.filter(v => v.isWinner).length > 0 ? vC.length / val.filter(v => v.isWinner).length * 100 : 0;
          const overfit = tPrec - vPrec;

          cvResults.push({ feat, dir, thresh, trainPrec: tPrec, trainRec: tRec, valPrec: vPrec, valRec: vRec, overfit });
        }
      }
    }

    cvResults.sort((a, b) => b.valPrec - a.valPrec);
    console.log(`\n   Best CV-stable features (low overfit, high val precision):\n`);
    console.log(`   ${'FEAT'.padEnd(22)} ${'DIR'.padStart(3)} ${'THR'.padStart(8)} ${'TrPrec'.padStart(7)} ${'TrRec'.padStart(6)} ${'VlPrec'.padStart(7)} ${'VlRec'.padStart(6)} ${'Overfit'.padStart(7)}`);
    for (const r of cvResults.filter(r => r.valPrec > 0).slice(0, 10)) {
      console.log(`   ${r.feat.padEnd(22)} ${r.dir.padStart(3)} ${r.thresh.toFixed(3).padStart(8)} ${r.trainPrec.toFixed(1).padStart(7)} ${r.trainRec.toFixed(1).padStart(6)} ${r.valPrec.toFixed(1).padStart(7)} ${r.valRec.toFixed(1).padStart(6)} ${r.overfit.toFixed(1).padStart(7)}`);
    }
  }

  // ── 10. FINAL REPORT ─────────────────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📋 FINAL REPORT & RECOMMENDATIONS`);
  console.log(`═`.repeat(80));

  const topEv = allGrids[0];
  console.log(`\n   Best single-feature by EV: ${topEv.feat} ${topEv.dir} ${topEv.thresh.toFixed(3)}`);
  console.log(`     EV: ${topEv.ev.toFixed(2)} | Prec: ${topEv.prec.toFixed(1)}% | Rec: ${topEv.rec.toFixed(1)}% | Sig/d: ${topEv.signalsPerDay.toFixed(1)}`);
  console.log(`     Current system EV: ${evC.toFixed(2)}`);

  const improvement = evC !== 0 ? ((topEv.ev - evC) / Math.abs(evC) * 100).toFixed(1) : '∞';
  console.log(`\n   EV Improvement vs Current: ${improvement}%`);

  console.log(`\n   Top 5 most important features (by |correlation| with ROI):`);
  for (const imp of importances.slice(0, 5)) {
    const dir = imp.wMean > imp.lMean ? '↑ higher = better' : '↓ lower = better';
    console.log(`     ${imp.name.padEnd(22)} corr=${imp.corr.toFixed(3)} | W_mean=${imp.wMean.toFixed(3)} L_mean=${imp.lMean.toFixed(3)} ${dir}`);
  }

  // ── Winner ROI distribution ──────────────────────────────────────────────
  console.log(`\n   Winner ROI Distribution:`);
  const roiBins = [2, 3, 5, 10, 25, 50, 100, Infinity];
  for (let i = 0; i < roiBins.length - 1; i++) {
    const lo = roiBins[i], hi = roiBins[i + 1];
    const count = W.filter(v => v.roi >= lo && v.roi < hi).length;
    const label = hi === Infinity ? `${lo}+ x` : `${lo}-${hi}x`;
    const bar = '█'.repeat(Math.min(40, count * 5));
    console.log(`     ${label.padStart(8)}: ${String(count).padStart(3)} ${bar}`);
  }

  const elapsed = ((Date.now() - T0) / 1000).toFixed(1);
  console.log(`\n═`.repeat(80));
  console.log(`✅ Completed in ${elapsed}s.`);
  console.log(`═`.repeat(80));

  await mongoose.disconnect();
}

main().catch(e => { console.error('❌', e); process.exit(1); });
