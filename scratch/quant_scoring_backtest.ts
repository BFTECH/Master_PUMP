/**
 * QUANT SCORING BACKTEST — Continuous Weighted Scoring Model
 * 
 * No binary rules. Every feature contributes evidence via percentile rank.
 * Realistic backtest: slippage, liquidity cap, realistic exits, fixed capital.
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

// ─── Schema ───────────────────────────────────────────────────────────────────

const TokenS = new mongoose.Schema({
  mint: String, symbol: String, name: String, firstSeenAt: Date,
  marketcap: Number, liquidity: Number, holders: Number,
  alphaScore: Number, riskScore: Number, status: String, buyVelocity: Number,
  momentum: Number,
  riskBreakdown: {
    buyerHHI: Number, creatorSells: Number, bundledSupply: Number,
    recycledDeployer: Number, fakeMomentum: Number, fakeLiquidity: Number,
    creatorConcentration: Number, washTrading: Number, sniperOnlyActivity: Number,
    instantDumps: Number,
  },
  metrics: [{
    timestamp: Date, marketcap: Number, liquidity: Number, holders: Number,
    buyCount: Number, sellCount: Number,
  }],
  netHolderGrowth5m: Number, organicGrowth: Number,
  devTrustScore: Number, clusterTrustScore: Number,
  sustainabilityScore: Number, confidenceScore: Number,
  layer3FinalScore: Number,
}, { strict: false, collection: 'tokens' });

const AlertS = new mongoose.Schema({
  tokenMint: String, alertType: String, createdAt: Date, telegramSent: Boolean,
}, { strict: false, collection: 'alerts' });

// ─── Types ────────────────────────────────────────────────────────────────────

interface TokenRow {
  mint: string; symbol: string; ageSec: number;
  hhi: number; creatorSells: number; bundledSupply: number;
  recycledDeployer: number; fakeMomentum: number; fakeLiquidity: number;
  creatorConcentration: number; washTrading: number; sniperOnlyActivity: number;
  instantDumps: number;
  alphaScore: number; riskScore: number; buyVelocity: number;
  holders: number; liquidity: number; marketcap: number;
  netHolderGrowth5m: number; organicGrowth: number;
  devTrustScore: number; clusterTrustScore: number;
  sustainabilityScore: number; confidenceScore: number;
  layer3FinalScore: number;
  // Computed
  mcapToLiq: number; liqPerHolder: number;
  hhiXage: number;
  // ROI
  initialMc: number; peakMc: number; roi: number;
  roi2x: boolean; roi5x: boolean; roi10x: boolean;
  wasAlerted: boolean;
  // PnL (computed during backtest)
  score: number;
  pnlSol: number;
  exitMc: number;
}

// ─── Feature definition ───────────────────────────────────────────────────────

interface FeatureDef {
  name: string;
  get: (r: TokenRow) => number;
  direction: 'higher' | 'lower';  // higher=better or lower=better
}

const FEATURES: FeatureDef[] = [
  // RiskBreakdown features
  { name: 'hhi',                  get: r => r.hhi,                  direction: 'lower' },
  { name: 'bundledSupply',        get: r => r.bundledSupply,        direction: 'lower' },
  { name: 'recycledDeployer',     get: r => r.recycledDeployer,     direction: 'lower' },
  { name: 'fakeMomentum',         get: r => r.fakeMomentum,         direction: 'lower' },
  { name: 'fakeLiquidity',        get: r => r.fakeLiquidity,        direction: 'lower' },
  { name: 'creatorConcentration', get: r => r.creatorConcentration, direction: 'lower' },
  { name: 'washTrading',          get: r => r.washTrading,          direction: 'higher' },
  { name: 'sniperOnlyActivity',   get: r => r.sniperOnlyActivity,   direction: 'higher' },
  { name: 'instantDumps',         get: r => r.instantDumps,         direction: 'higher' },
  // Core metrics
  { name: 'alphaScore',           get: r => r.alphaScore,           direction: 'higher' },
  { name: 'buyVelocity',          get: r => r.buyVelocity,          direction: 'higher' },
  { name: 'holders',              get: r => r.holders,              direction: 'higher' },
  { name: 'liquidity',            get: r => r.liquidity,            direction: 'higher' },
  { name: 'marketcap',            get: r => r.marketcap,            direction: 'higher' },
  { name: 'netHolderGrowth5m',    get: r => r.netHolderGrowth5m,    direction: 'higher' },
  { name: 'organicGrowth',        get: r => r.organicGrowth,        direction: 'higher' },
  { name: 'devTrustScore',        get: r => r.devTrustScore,        direction: 'higher' },
  { name: 'clusterTrustScore',    get: r => r.clusterTrustScore,    direction: 'higher' },
  { name: 'sustainabilityScore',  get: r => r.sustainabilityScore,  direction: 'higher' },
  { name: 'confidenceScore',      get: r => r.confidenceScore,      direction: 'higher' },
  { name: 'layer3FinalScore',     get: r => r.layer3FinalScore,     direction: 'higher' },
  // Derived features
  { name: 'mcapToLiq',            get: r => r.mcapToLiq,            direction: 'higher' },
  { name: 'liqPerHolder',         get: r => r.liqPerHolder,         direction: 'higher' },
  { name: 'hhiXage',              get: r => r.hhiXage,              direction: 'lower' },
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function safe(v: any, d: number): number { return v != null && !isNaN(v) && isFinite(v) ? v : d; }
function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }

// Percentile lookup from sorted array
function percentileOf(sorted: number[], val: number): number {
  if (sorted.length === 0) return 0.5;
  // Find position via binary search
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < val) lo = mid + 1;
    else hi = mid;
  }
  return lo / sorted.length;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const T0 = Date.now();
  console.log('📊 CONTINUOUS SCORING MODEL — Realistic Backtest');
  console.log('═'.repeat(80));
  console.log('Assumptions:');
  console.log('  Capital: 0.1 SOL per trade (fixed, no compounding)');
  console.log('  Entry: at first metric marketcap + 3% slippage');
  console.log('  Exit winners: at 50% of peak MC (realistic top-catch) - 5% slippage');
  console.log('  Exit losers: at 20% of initial MC');
  console.log('  Liquidity cap: max position = 2% of liquidity pool');
  console.log('  Kill switch: recycledDeployer > 0 → score = 0');
  console.log('');

  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 10000, maxPoolSize: 3 });
  const Token = mongoose.model('Token', TokenS);
  const Alert = mongoose.model('Alert', AlertS);

  // ── 1. DATA EXTRACTION ──────────────────────────────────────────────────
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  console.log(`🔍 Extracting tokens since ${cutoff.toISOString()}...`);

  const rows: TokenRow[] = [];
  const BATCH = 150;
  let skip = 0;

  while (skip < 15000) {
    try {
      const docs = await Token.find({
        firstSeenAt: { $gte: cutoff },
        'riskBreakdown.buyerHHI': { $exists: true },
        'metrics.0': { $exists: true },
      })
        .select('mint symbol firstSeenAt marketcap liquidity holders alphaScore riskScore status buyVelocity momentum riskBreakdown metrics netHolderGrowth5m organicGrowth devTrustScore clusterTrustScore sustainabilityScore confidenceScore layer3FinalScore')
        .sort({ firstSeenAt: -1 })
        .skip(skip).limit(BATCH).lean().maxTimeMS(12000);

      if (docs.length === 0) break;

      for (const d of docs) {
        const rb = (d as any).riskBreakdown || {};
        const metrics = (d as any).metrics || [];

        const mcapVals: number[] = [];
        const liqVals: number[] = [];
        for (const m of metrics) {
          if (m.marketcap && m.marketcap > 0) mcapVals.push(m.marketcap);
          if (m.liquidity && m.liquidity > 0) liqVals.push(m.liquidity);
        }

        const initialMc = mcapVals[0] || (d as any).marketcap || 5000;
        const peakMc = Math.max(...mcapVals, (d as any).marketcap || 0);
        const roi = initialMc > 0 ? peakMc / initialMc : 0;
        const ageSec = (Date.now() - new Date((d as any).firstSeenAt).getTime()) / 1000;
        const liq = safe((d as any).liquidity, 0);
        const mcap = safe((d as any).marketcap, 0);
        const hld = safe((d as any).holders, 1);
        const hhi = safe(rb.buyerHHI, 1);

        rows.push({
          mint: (d as any).mint, symbol: (d as any).symbol || '???',
          ageSec,
          hhi, creatorSells: safe(rb.creatorSells, 0),
          bundledSupply: safe(rb.bundledSupply, 1),
          recycledDeployer: safe(rb.recycledDeployer, 1),
          fakeMomentum: safe(rb.fakeMomentum, 1),
          fakeLiquidity: safe(rb.fakeLiquidity, 1),
          creatorConcentration: safe(rb.creatorConcentration, 1),
          washTrading: safe(rb.washTrading, 1),
          sniperOnlyActivity: safe(rb.sniperOnlyActivity, 0),
          instantDumps: safe(rb.instantDumps, 1),
          alphaScore: safe((d as any).alphaScore, 0),
          riskScore: safe((d as any).riskScore, 0),
          buyVelocity: safe((d as any).buyVelocity, 0),
          holders: hld, liquidity: liq, marketcap: mcap,
          netHolderGrowth5m: safe((d as any).netHolderGrowth5m, 0),
          organicGrowth: safe((d as any).organicGrowth, 0),
          devTrustScore: safe((d as any).devTrustScore, 0),
          clusterTrustScore: safe((d as any).clusterTrustScore, 0),
          sustainabilityScore: safe((d as any).sustainabilityScore, 0),
          confidenceScore: safe((d as any).confidenceScore, 0),
          layer3FinalScore: safe((d as any).layer3FinalScore, 0),
          mcapToLiq: liq > 0 ? mcap / liq : 0,
          liqPerHolder: hld > 0 ? liq / hld : 0,
          hhiXage: hhi * Math.log10(ageSec + 1),
          initialMc, peakMc, roi,
          roi2x: roi >= 2, roi5x: roi >= 5, roi10x: roi >= 10,
          wasAlerted: false,
          score: 0, pnlSol: 0, exitMc: 0,
        });
      }

      skip += BATCH;
      if (rows.length % 1000 === 0) console.log(`   Extracted ${rows.length} rows...`);
    } catch (e: any) {
      console.log(`   Batch @skip=${skip} failed: ${e.message}. Stopping.`);
      break;
    }
  }

  console.log(`   Total: ${rows.length} tokens.`);

  // Alert lookup
  const mints = rows.map(r => r.mint);
  const alertedSet = new Set<string>();
  for (let i = 0; i < mints.length; i += 200) {
    try {
      const a = await Alert.find({ tokenMint: { $in: mints.slice(i, i + 200) }, alertType: 'safe_early' })
        .select('tokenMint').lean().maxTimeMS(5000);
      for (const x of a) alertedSet.add((x as any).tokenMint);
    } catch {}
  }
  for (const r of rows) r.wasAlerted = alertedSet.has(r.mint);

  const W2 = rows.filter(r => r.roi2x);
  const W5 = rows.filter(r => r.roi5x);
  const L = rows.filter(r => !r.roi2x);
  console.log(`   ≥2x: ${W2.length} | ≥5x: ${W5.length} | <2x: ${L.length} | Alerted: ${alertedSet.size}`);

  // ── 2. TEMPORAL SPLIT ────────────────────────────────────────────────────
  const sorted = [...rows].sort((a, b) => a.ageSec - b.ageSec); // oldest first
  const n = sorted.length;
  const trainEnd = Math.floor(n * 0.60);
  const valEnd = Math.floor(n * 0.80);

  const train = sorted.slice(0, trainEnd);
  const val = sorted.slice(trainEnd, valEnd);
  const test = sorted.slice(valEnd);

  console.log(`\n   Split: Train=${train.length} | Val=${val.length} | Test=${test.length}`);
  console.log(`   Train W2=${train.filter(r=>r.roi2x).length} | Val W2=${val.filter(r=>r.roi2x).length} | Test W2=${test.filter(r=>r.roi2x).length}`);

  // ── 3. FEATURE CORRELATION (on TRAINING only) ────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 FEATURE CORRELATIONS (Training set only)`);
  console.log(`═`.repeat(80));

  type FeatWeight = { name: string; corr: number; absCorr: number; weight: number; dir: string };
  const featWeights: FeatWeight[] = [];

  for (const f of FEATURES) {
    const vals = train.map(r => f.get(r));
    const roiLogs = train.map(r => Math.log2(r.roi + 0.01));
    const meanX = vals.reduce((a, b) => a + b, 0) / vals.length;
    const meanY = roiLogs.reduce((a, b) => a + b, 0) / roiLogs.length;
    let num = 0, dx2 = 0, dy2 = 0;
    for (let i = 0; i < vals.length; i++) {
      const dx = vals[i] - meanX, dy = roiLogs[i] - meanY;
      num += dx * dy; dx2 += dx * dx; dy2 += dy * dy;
    }
    const corr = dx2 > 0 && dy2 > 0 ? num / Math.sqrt(dx2 * dy2) : 0;

    featWeights.push({
      name: f.name, corr, absCorr: Math.abs(corr),
      weight: 0, // filled below
      dir: f.direction,
    });
  }

  // Normalize weights: each feature gets weight = absCorr / sum(absCorr)
  const totalAbs = featWeights.reduce((s, fw) => s + fw.absCorr, 0);
  for (const fw of featWeights) fw.weight = totalAbs > 0 ? fw.absCorr / totalAbs : 0;

  // Also compute correlation WITH direction sign for final display
  // Recalculate with correct sign
  for (const fw of featWeights) {
    const f = FEATURES.find(ff => ff.name === fw.name)!;
    const vals = train.map(r => f.get(r));
    const roiLogs = train.map(r => Math.log2(r.roi + 0.01));
    const meanX = vals.reduce((a, b) => a + b, 0) / vals.length;
    const meanY = roiLogs.reduce((a, b) => a + b, 0) / roiLogs.length;
    let num = 0, dx2 = 0, dy2 = 0;
    for (let i = 0; i < vals.length; i++) {
      const dx = vals[i] - meanX, dy = roiLogs[i] - meanY;
      num += dx * dy; dx2 += dx * dx; dy2 += dy * dy;
    }
    fw.corr = dx2 > 0 && dy2 > 0 ? num / Math.sqrt(dx2 * dy2) : 0;
    fw.absCorr = Math.abs(fw.corr);
  }
  // Re-normalize
  const totalAbs2 = featWeights.reduce((s, fw) => s + fw.absCorr, 0);
  for (const fw of featWeights) fw.weight = totalAbs2 > 0 ? fw.absCorr / totalAbs2 : 0;

  featWeights.sort((a, b) => b.absCorr - a.absCorr);

  console.log(`\n   ${'FEATURE'.padEnd(22)} ${'CORR'.padStart(7)} ${'WEIGHT'.padStart(7)} ${'DIR'.padStart(8)}`);
  console.log(`   ${'─'.repeat(50)}`);
  for (const fw of featWeights) {
    console.log(`   ${fw.name.padEnd(22)} ${fw.corr.toFixed(4).padStart(7)} ${fw.weight.toFixed(3).padStart(7)} ${fw.dir.padStart(8)}`);
  }

  // ── 4. BUILD SCORING MODEL ───────────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 SCORING MODEL`);
  console.log(`═`.repeat(80));

  // Pre-compute percentile distributions from TRAINING set
  const percentiles: Map<string, number[]> = new Map();
  for (const f of FEATURES) {
    const vals = train.map(r => f.get(r)).filter(v => isFinite(v)).sort((a, b) => a - b);
    percentiles.set(f.name, vals);
  }

  // Score function
  function scoreToken(r: TokenRow): number {
    // Kill switch
    if (r.recycledDeployer > 0) return 0;

    let score = 0;
    for (const f of FEATURES) {
      const fw = featWeights.find(w => w.name === f.name);
      if (!fw || fw.weight === 0) continue;

      const val = f.get(r);
      const dist = percentiles.get(f.name);
      if (!dist || dist.length < 2) continue;

      const pct = percentileOf(dist, val);
      // If "lower is better", invert
      const normPct = f.direction === 'lower' ? 1 - pct : pct;

      score += fw.weight * normPct;
    }

    return clamp(score, 0, 1);
  }

  // Score all tokens
  for (const r of rows) r.score = scoreToken(r);

  console.log(`\n   Score distribution (all ${rows.length} tokens):`);
  const scoreSorted = rows.map(r => r.score).sort((a, b) => a - b);
  for (const pct of [50, 75, 90, 95, 99, 100]) {
    const idx = Math.floor(scoreSorted.length * pct / 100) - 1;
    console.log(`     P${pct}: ${scoreSorted[Math.max(0, idx)].toFixed(4)}`);
  }

  // ── 5. REALISTIC BACKTEST ────────────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 REALISTIC BACKTEST`);
  console.log(`═`.repeat(80));

  // Sort test set by score descending (highest score first)
  const testSorted = [...test].sort((a, b) => b.score - a.score);

  // Backtest params
  const CAPITAL_PER_TRADE = 0.1; // SOL
  const ENTRY_SLIPPAGE = 0.03;    // 3%
  const EXIT_SLIPPAGE = 0.05;     // 5%
  const EXIT_FRACTION_OF_PEAK = 0.50; // Winners: sell at 50% of peak
  const EXIT_FRACTION_OF_INITIAL = 0.20; // Losers: sell at 20% of initial
  const MAX_LIQ_FRACTION = 0.02;  // Max 2% of liquidity pool

  for (const r of testSorted) {
    // Entry: buy at initial MC + slippage
    const entryPrice = r.initialMc * (1 + ENTRY_SLIPPAGE);
    
    // How much SOL to spend
    const solSpent = CAPITAL_PER_TRADE;

    // Liquidity constraint: max position = 2% of liquidity
    const maxPositionByLiq = r.liquidity * MAX_LIQ_FRACTION;
    const actualSpent = Math.min(solSpent, maxPositionByLiq);

    if (actualSpent <= 0) {
      r.pnlSol = 0;
      continue;
    }

    // Tokens bought
    const tokensBought = actualSpent / entryPrice;

    if (r.roi2x) {
      // Winner: exit at EXIT_FRACTION_OF_PEAK of peak MC, minus exit slippage
      const exitMc = r.peakMc * EXIT_FRACTION_OF_PEAK;
      const exitPricePerToken = exitMc / 1e9; // MC to price per token (assuming 1B supply)
      const exitPrice = exitPricePerToken * (1 - EXIT_SLIPPAGE);
      const solReturned = tokensBought * exitPrice;
      
      // Cap at peak * EXIT_FRACTION to prevent unrealistic returns
      r.exitMc = exitMc;
      r.pnlSol = solReturned - actualSpent;
    } else {
      // Loser: exit at fraction of initial MC
      const exitMc = r.initialMc * EXIT_FRACTION_OF_INITIAL;
      const exitPricePerToken = exitMc / 1e9;
      const exitPrice = exitPricePerToken * (1 - EXIT_SLIPPAGE);
      const solReturned = tokensBought * exitPrice;
      r.exitMc = exitMc;
      r.pnlSol = solReturned - actualSpent;
    }
  }

  // ── 6. EVALUATE AT DIFFERENT SCORE THRESHOLDS ────────────────────────────
  console.log(`\n   Backtest at different score thresholds (Test set, ${test.length} tokens):\n`);
  console.log(`   ${'SCORE≥'.padStart(7)} ${'SIGS'.padStart(5)} ${'W%'.padStart(5)} ${'W_Caught'.padStart(8)} ${'REC%'.padStart(6)} ${'PNL(sol)'.padStart(10)} ${'PF'.padStart(7)} ${'EV/sig'.padStart(8)}`);
  console.log(`   ${'─'.repeat(60)}`);

  const thresholds = [0.95, 0.90, 0.85, 0.80, 0.75, 0.70, 0.65, 0.60, 0.55, 0.50];
  let bestEv = -Infinity, bestThreshold = 0;

  for (const thresh of thresholds) {
    const signals = testSorted.filter(r => r.score >= thresh);
    if (signals.length === 0) continue;

    const winners = signals.filter(r => r.roi2x);
    const totalPnl = signals.reduce((s, r) => s + r.pnlSol, 0);
    const avgPnl = signals.length > 0 ? totalPnl / signals.length : 0;
    
    // Profit Factor: gross profit / gross loss
    const grossProfit = winners.reduce((s, r) => s + Math.max(0, r.pnlSol), 0);
    const grossLoss = signals.filter(r => !r.roi2x).reduce((s, r) => s + Math.abs(Math.min(0, r.pnlSol)), 0);
    const pf = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? 999 : 0);

    const winRate = signals.length > 0 ? winners.length / signals.length * 100 : 0;
    const rec = W2.length > 0 ? winners.filter(r => test.includes(r)).length / test.filter(r => r.roi2x).length * 100 : 0;

    console.log(`   ${thresh.toFixed(2).padStart(7)} ${String(signals.length).padStart(5)} ${winRate.toFixed(1).padStart(5)} ${`${winners.length}/${test.filter(r=>r.roi2x).length}`.padStart(8)} ${rec.toFixed(1).padStart(6)} ${totalPnl.toFixed(4).padStart(10)} ${pf.toFixed(2).padStart(7)} ${avgPnl.toFixed(4).padStart(8)}`);

    if (avgPnl > bestEv) { bestEv = avgPnl; bestThreshold = thresh; }
  }

  console.log(`\n   🏆 Best threshold by EV/signal: score ≥ ${bestThreshold.toFixed(2)} (EV=${bestEv.toFixed(4)} SOL/trade)`);

  // ── 7. COMPARE WITH CURRENT SYSTEM ───────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 COMPARISON: Scoring Model vs Current Two-Gate`);
  console.log(`═`.repeat(80));

  // Current system: safe_early alerts in test set
  const currentSignals = test.filter(r => r.wasAlerted);
  
  // Simulate realistic PnL for current system
  for (const r of currentSignals) {
    const entryPrice = r.initialMc * (1 + ENTRY_SLIPPAGE);
    const maxPos = r.liquidity * MAX_LIQ_FRACTION;
    const spent = Math.min(CAPITAL_PER_TRADE, maxPos);
    if (spent <= 0) { r.pnlSol = 0; continue; }
    const tokensBought = spent / entryPrice;
    if (r.roi2x) {
      const exitMc = r.peakMc * EXIT_FRACTION_OF_PEAK;
      const exitPrice = exitMc / 1e9 * (1 - EXIT_SLIPPAGE);
      r.pnlSol = tokensBought * exitPrice - spent;
    } else {
      const exitMc = r.initialMc * EXIT_FRACTION_OF_INITIAL;
      const exitPrice = exitMc / 1e9 * (1 - EXIT_SLIPPAGE);
      r.pnlSol = tokensBought * exitPrice - spent;
    }
  }

  // Best model signals
  const modelSignals = testSorted.filter(r => r.score >= bestThreshold);
  const modelWinners = modelSignals.filter(r => r.roi2x);
  const modelPnl = modelSignals.reduce((s, r) => s + r.pnlSol, 0);

  const curWinners = currentSignals.filter(r => r.roi2x);
  const curPnl = currentSignals.reduce((s, r) => s + r.pnlSol, 0);

  console.log(`\n   Current Two-Gate (safe_early alerts in test set):`);
  console.log(`     Signals: ${currentSignals.length} | Winners: ${curWinners.length} | PnL: ${curPnl.toFixed(4)} SOL | EV/sig: ${currentSignals.length>0?(curPnl/currentSignals.length).toFixed(4):'0'}`);

  console.log(`\n   Scoring Model (≥${bestThreshold.toFixed(2)} in test set):`);
  console.log(`     Signals: ${modelSignals.length} | Winners: ${modelWinners.length} | PnL: ${modelPnl.toFixed(4)} SOL | EV/sig: ${modelSignals.length>0?(modelPnl/modelSignals.length).toFixed(4):'0'}`);

  const improvement = curPnl !== 0 ? ((modelPnl - curPnl) / Math.abs(curPnl) * 100).toFixed(1) : 'N/A';
  console.log(`\n   PnL Improvement: ${improvement}%`);
  console.log(`   Extra winners caught: ${modelWinners.length - curWinners.length}`);

  // ── 8. TOP SIGNALS DETAIL ────────────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📋 TOP 15 SCORED TOKENS (Test set)`);
  console.log(`═`.repeat(80));

  const top15 = testSorted.slice(0, 15);
  console.log(`\n   ${'RANK'.padStart(4)} ${'SYM'.padEnd(7)} ${'SCORE'.padStart(6)} ${'ROI'.padStart(6)} ${'HHI'.padStart(6)} ${'PNL(sol)'.padStart(9)} ${'WIN?'.padStart(5)} ${'REJECT_REASON'}`);
  console.log(`   ${'─'.repeat(70)}`);

  for (let i = 0; i < top15.length; i++) {
    const r = top15[i];
    const winLabel = r.roi2x ? '✅' : '❌';
    const rejectReasons: string[] = [];
    // Check which features scored low
    for (const f of FEATURES.slice(0, 8)) {
      const val = f.get(r);
      const dist = percentiles.get(f.name);
      if (dist && dist.length > 0) {
        const pct = percentileOf(dist, val);
        const normPct = f.direction === 'lower' ? 1 - pct : pct;
        if (normPct < 0.2) rejectReasons.push(`${f.name}=${val.toFixed(2)}(p${(normPct*100).toFixed(0)})`);
      }
    }
    const reasons = rejectReasons.slice(0, 3).join(', ') || '—';
    console.log(`   ${String(i+1).padStart(4)} ${r.symbol.slice(0,6).padEnd(7)} ${r.score.toFixed(4).padStart(6)} ${r.roi.toFixed(1).padStart(5)}x ${r.hhi.toFixed(3).padStart(6)} ${r.pnlSol.toFixed(4).padStart(9)} ${winLabel.padStart(5)} ${reasons}`);
  }

  // ── 9. WINNER RECOVERY ───────────────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📋 WINNER RECOVERY — Test set winners NOT caught by model`);
  console.log(`═`.repeat(80));

  const testWinners = test.filter(r => r.roi2x);
  const missedWinners = testWinners.filter(r => r.score < bestThreshold);
  
  if (missedWinners.length > 0) {
    console.log(`\n   Missed ${missedWinners.length}/${testWinners.length} winners:\n`);
    for (const w of missedWinners.sort((a,b)=>b.roi-a.roi)) {
      console.log(`   ${w.symbol.padEnd(7)} ROI:${w.roi.toFixed(1).padStart(5)}x Score:${w.score.toFixed(4)} HHI:${w.hhi.toFixed(3)} deployer:${w.recycledDeployer} liq:${w.liquidity}`);
    }
  } else {
    console.log(`\n   ✅ All test winners caught!`);
  }

  // ── 10. SCORE VS ROI CORRELATION ─────────────────────────────────────────
  console.log(`\n═`.repeat(80));
  console.log(`📊 SCORE VS ROI DISTRIBUTION`);
  console.log(`═`.repeat(80));

  const scoreBins = [0.0, 0.3, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
  console.log(`\n   ${'SCORE RANGE'.padStart(12)} ${'#TOKENS'.padStart(7)} ${'#WINS'.padStart(6)} ${'WIN%'.padStart(6)} ${'AVG ROI'.padStart(8)} ${'MED ROI'.padStart(8)}`);
  console.log(`   ${'─'.repeat(55)}`);

  for (let i = 0; i < scoreBins.length - 1; i++) {
    const lo = scoreBins[i], hi = scoreBins[i + 1];
    const inBin = testSorted.filter(r => r.score >= lo && r.score < hi);
    const wins = inBin.filter(r => r.roi2x);
    const winRate = inBin.length > 0 ? wins.length / inBin.length * 100 : 0;
    const avgRoi = wins.length > 0 ? wins.reduce((s,r)=>s+r.roi,0)/wins.length : 0;
    const rois = wins.map(r=>r.roi).sort((a,b)=>a-b);
    const medRoi = rois.length > 0 ? rois[Math.floor(rois.length/2)] : 0;
    console.log(`   [${lo.toFixed(1)}-${hi.toFixed(1)}) ${String(inBin.length).padStart(7)} ${String(wins.length).padStart(6)} ${winRate.toFixed(1).padStart(6)} ${avgRoi.toFixed(1).padStart(7)}x ${medRoi.toFixed(1).padStart(7)}x`);
  }

  const elapsed = ((Date.now() - T0) / 1000).toFixed(1);
  console.log(`\n═`.repeat(80));
  console.log(`✅ Completed in ${elapsed}s.`);
  console.log(`   Model: ${FEATURES.length} features, weighted percentile scoring`);
  console.log(`   Backtest: 0.1 SOL/trade, 50% peak exit, slippage included`);
  console.log(`═`.repeat(80));

  await mongoose.disconnect();
}

main().catch(e => { console.error('❌', e); process.exit(1); });
