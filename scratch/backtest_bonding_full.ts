/**
 * backtest_bonding_full.ts
 * Complete bonding curve backtest — processes tokens via MongoDB cursor,
 * writes results incrementally to back_2.txt.
 * 
 * Run with PM2 processes stopped for maximum MongoDB throughput.
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config({ path: '/var/www/master_pump/.env' });

const OUT = '/root/workspace/master_pump/back_2.txt';
const GRAD_MC = 75_000;
const THRESHOLDS = [40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90];
const BATCH_SIZE = 500;

interface MetricPoint {
  timestamp: Date;
  marketcap: number;
  liquidity: number;
  holders: number;
  buyCount: number;
  sellCount: number;
  volume: number;
}

interface TokenDoc {
  mint: string;
  symbol: string;
  status: string;
  marketcap: number;
  liquidity: number;
  holders: number;
  firstSeenAt: Date;
  graduatedAt?: Date;
  metrics: MetricPoint[];
  riskBreakdown?: {
    buyerHHI?: number;
    creatorSells?: number;
    bundledSupply?: number;
    recycledDeployer?: number;
  };
}

interface EntryEvent {
  token: string;
  symbol: string;
  threshold: number;
  entryTimestamp: string;
  entryMC: number;
  entryLiquidity: number;
  graduated: boolean;
  graduationTimestamp: string | null;
  timeToGradSec: number;
  maxROI: number;
  roiAtGrad: number;
  maxDD: number;
  ddBeforeMaxROI: number;
  hhi: number;
  creatorSells: number;
  bundledSupply: number;
  holderCount: number;
  buyCount: number;
  sellCount: number;
}

let lines: string[] = [];
let entryEvents: EntryEvent[] = [];

function log(msg: string) {
  console.log(msg);
  lines.push(msg);
}

function saveProgress() {
  fs.writeFileSync(OUT, lines.join('\n'));
}

/**
 * Find the first metrics snapshot where MC >= thresholdMC.
 * Returns index, or -1 if never crossed.
 */
function findFirstCrossing(metrics: MetricPoint[], thresholdMC: number): number {
  for (let i = 0; i < metrics.length; i++) {
    if ((metrics[i].marketcap || 0) >= thresholdMC) return i;
  }
  return -1;
}

/**
 * Compute max ROI from entry point to any subsequent point.
 * ROI = (peakMC - entryMC) / entryMC
 */
function computeMaxROI(metrics: MetricPoint[], entryMC: number, startIdx: number): number {
  let peak = entryMC;
  for (let i = startIdx; i < metrics.length; i++) {
    if ((metrics[i].marketcap || 0) > peak) peak = metrics[i].marketcap || 0;
  }
  return (peak - entryMC) / Math.max(entryMC, 1);
}

/**
 * Compute max drawdown from entry to graduation (or end).
 */
function computeMaxDD(metrics: MetricPoint[], entryMC: number, startIdx: number): number {
  let maxDD = 0;
  let peak = entryMC;
  for (let i = startIdx; i < metrics.length; i++) {
    const mc = metrics[i].marketcap || 0;
    if (mc > peak) peak = mc;
    const dd = (peak - mc) / Math.max(peak, 1);
    if (dd > maxDD) maxDD = dd;
  }
  return maxDD;
}

function computeDDBeforePeak(metrics: MetricPoint[], entryMC: number, startIdx: number): number {
  let maxDD = 0;
  let runningPeak = entryMC;
  let globalPeakIdx = startIdx;
  let globalPeak = entryMC;

  // First find the global peak index
  for (let i = startIdx; i < metrics.length; i++) {
    if ((metrics[i].marketcap || 0) > globalPeak) {
      globalPeak = metrics[i].marketcap || 0;
      globalPeakIdx = i;
    }
  }

  // DD before global peak
  for (let i = startIdx; i <= globalPeakIdx; i++) {
    const mc = metrics[i].marketcap || 0;
    if (mc > runningPeak) runningPeak = mc;
    const dd = (runningPeak - mc) / Math.max(runningPeak, 1);
    if (dd > maxDD) maxDD = dd;
  }
  return maxDD;
}

async function main() {
  fs.writeFileSync(OUT, '');
  const startTime = Date.now();

  await mongoose.connect(process.env.MONGO_URI!);
  const db = mongoose.connection.db!;
  const tokens = db.collection<TokenDoc>('tokens');

  log('═══════════════════════════════════════════════════');
  log('  BONDING CURVE BACKTEST — COMPLETO');
  log('═══════════════════════════════════════════════════');
  log(`  Start: ${new Date().toISOString()}`);
  log('');

  // ── Query tokens with metrics that reached at least 40% of bonding curve ──
  const minMC = GRAD_MC * 0.4; // $30K
  const totalEligible = await tokens.countDocuments({
    marketcap: { $gte: minMC },
    'metrics.0': { $exists: true },
  });
  log(`📊 Tokens with MC >= $30K and metrics[]: ${totalEligible.toLocaleString()}`);
  log('');

  // ── Process in batches ──
  const cursor = tokens.find({
    marketcap: { $gte: minMC },
    'metrics.0': { $exists: true },
  }, {
    projection: {
      mint: 1, symbol: 1, status: 1, marketcap: 1, liquidity: 1, holders: 1,
      firstSeenAt: 1, graduatedAt: 1, metrics: 1,
      'riskBreakdown.buyerHHI': 1, 'riskBreakdown.creatorSells': 1,
      'riskBreakdown.bundledSupply': 1,
    },
  }).batchSize(BATCH_SIZE);

  let processed = 0;
  const thresholdCounts: Record<number, { total: number; graduated: number }> = {};
  for (const t of THRESHOLDS) thresholdCounts[t] = { total: 0, graduated: 0 };

  while (await cursor.hasNext()) {
    const t = await cursor.next();
    if (!t || !t.metrics || t.metrics.length < 2) continue;
    processed++;

    const metrics = t.metrics.sort((a, b) =>
      new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    const hhi = t.riskBreakdown?.buyerHHI ?? 1;
    const creatorSells = t.riskBreakdown?.creatorSells ?? -1;
    const bundled = t.riskBreakdown?.bundledSupply ?? 0;
    const isGrad = t.status === 'graduated';

    // For each threshold, find first crossing
    for (const pct of THRESHOLDS) {
      const thresholdMC = GRAD_MC * pct / 100;
      const crossIdx = findFirstCrossing(metrics, thresholdMC);
      if (crossIdx === -1) continue;

      thresholdCounts[pct].total++;
      if (isGrad) thresholdCounts[pct].graduated++;

      const entryMC = metrics[crossIdx].marketcap || thresholdMC;
      const entryTs = metrics[crossIdx].timestamp;
      const maxROI = computeMaxROI(metrics, entryMC, crossIdx);
      const maxDD = computeMaxDD(metrics, entryMC, crossIdx);
      const ddBeforePeak = computeDDBeforePeak(metrics, entryMC, crossIdx);

      let timeToGrad = 0;
      let gradTs: string | null = null;
      let roiAtGrad = 0;
      if (isGrad && t.graduatedAt) {
        gradTs = t.graduatedAt.toISOString();
        timeToGrad = Math.round((new Date(t.graduatedAt).getTime() - new Date(entryTs).getTime()) / 1000);
        // Find ROI at graduation (last metric before graduation)
        const lastMetric = metrics[metrics.length - 1];
        roiAtGrad = ((lastMetric.marketcap || 0) - entryMC) / Math.max(entryMC, 1);
      }

      entryEvents.push({
        token: t.mint,
        symbol: t.symbol || '?',
        threshold: pct,
        entryTimestamp: new Date(entryTs).toISOString(),
        entryMC,
        entryLiquidity: t.liquidity || 0,
        graduated: isGrad,
        graduationTimestamp: gradTs,
        timeToGradSec: timeToGrad,
        maxROI,
        roiAtGrad,
        maxDD,
        ddBeforeMaxROI: ddBeforePeak,
        hhi,
        creatorSells,
        bundledSupply: bundled,
        holderCount: t.holders || 0,
        buyCount: metrics[crossIdx].buyCount || 0,
        sellCount: metrics[crossIdx].sellCount || 0,
      });
    }

    if (processed % 100 === 0) {
      process.stdout.write(`\r  Processed: ${processed} tokens, ${entryEvents.length} entry events...`);
    }

    // Periodic save
    if (processed % 500 === 0) {
      saveProgress();
    }
  }

  log(`\r  Processed: ${processed} tokens, ${entryEvents.length} entry events total.`);
  log('');

  // ── COMPUTE STATISTICS ──
  log('═══════════════════════════════════════════════════');
  log('  RESULTS BY THRESHOLD');
  log('═══════════════════════════════════════════════════');
  log('');
  log('  %    Tokens  Graduated   Rate   AvgROI  MedROI  AvgDD   AvgTime  EV');

  const summaryRows: any[] = [];

  for (const pct of THRESHOLDS) {
    const events = entryEvents.filter(e => e.threshold === pct);
    const gradEvents = events.filter(e => e.graduated);
    const nonGradEvents = events.filter(e => !e.graduated);

    const total = events.length;
    const gradCount = gradEvents.length;
    const gradRate = total > 0 ? (gradCount / total * 100) : 0;

    const rois = gradEvents.map(e => e.maxROI).sort((a, b) => a - b);
    const avgROI = rois.length > 0 ? rois.reduce((a, b) => a + b, 0) / rois.length : 0;
    const medROI = rois.length > 0 ? rois[Math.floor(rois.length / 2)] : 0;
    const p25ROI = rois.length > 0 ? rois[Math.floor(rois.length * 0.25)] : 0;
    const p75ROI = rois.length > 0 ? rois[Math.floor(rois.length * 0.75)] : 0;
    const maxROIVal = rois.length > 0 ? rois[rois.length - 1] : 0;
    const minROIVal = rois.length > 0 ? rois[0] : 0;

    const dds = gradEvents.map(e => e.maxDD);
    const avgDD = dds.length > 0 ? dds.reduce((a, b) => a + b, 0) / dds.length : 0;

    const times = gradEvents.filter(e => e.timeToGradSec > 0).map(e => e.timeToGradSec);
    const avgTime = times.length > 0 ? times.reduce((a, b) => a + b, 0) / times.length : 0;

    // EV = P(grad) * avgROI - P(no grad) * 0.85
    const ev = (gradRate / 100) * avgROI - (1 - gradRate / 100) * 0.85;

    const avgLossROI = nonGradEvents.length > 0
      ? nonGradEvents.reduce((a, e) => a + e.maxROI, 0) / nonGradEvents.length
      : -0.85;

    log(`  ${String(pct).padStart(2)}%  ${String(total).padStart(6)}  ${String(gradCount).padStart(8)}  ${gradRate.toFixed(1).padStart(5)}%  ${avgROI.toFixed(2).padStart(6)}  ${medROI.toFixed(2).padStart(6)}  ${(avgDD*100).toFixed(1).padStart(5)}%  ${(avgTime/60).toFixed(1).padStart(6)}m  ${ev.toFixed(2)}`);

    summaryRows.push({
      pct, total, gradCount, gradRate, avgROI, medROI, p25ROI, p75ROI, maxROI: maxROIVal, minROI: minROIVal,
      avgDD, avgTime, ev, avgLossROI,
    });
  }

  log('');
  log('── DETAILED ROI DISTRIBUTION PER THRESHOLD ──');
  for (const row of summaryRows) {
    const events = entryEvents.filter(e => e.threshold === row.pct && e.graduated);
    const rois = events.map(e => e.maxROI);
    rois.sort((a, b) => a - b);
    log(`  ${String(row.pct).padStart(2)}%: avg=${row.avgROI.toFixed(2)} med=${row.medROI.toFixed(2)} p25=${row.p25ROI.toFixed(2)} p75=${row.p75ROI.toFixed(2)} min=${row.minROI.toFixed(2)} max=${row.maxROI.toFixed(2)} n=${rois.length}`);
  }

  log('');
  log('── ROI BUCKETS (graduated only) ──');
  const buckets = [
    { min: 0, max: 0.5, label: '0-0.5x (loss)' },
    { min: 0.5, max: 1.0, label: '0.5-1x' },
    { min: 1.0, max: 2.0, label: '1-2x' },
    { min: 2.0, max: 5.0, label: '2-5x' },
    { min: 5.0, max: 10.0, label: '5-10x' },
    { min: 10.0, max: 999, label: '10x+' },
  ];
  for (const pct of [60, 70, 80]) {
    const events = entryEvents.filter(e => e.threshold === pct && e.graduated);
    log(`  --- ${pct}% threshold (${events.length} graduated) ---`);
    for (const b of buckets) {
      const cnt = events.filter(e => e.maxROI >= b.min && e.maxROI < b.max).length;
      const bar = '█'.repeat(Math.round(cnt / Math.max(1, events.length) * 40));
      log(`    ${b.label.padEnd(15)} ${String(cnt).padStart(4)} ${bar}`);
    }
  }

  log('');
  log('── NON-GRADUATED ANALYSIS ──');
  for (const pct of [50, 60, 70, 80]) {
    const nonGrad = entryEvents.filter(e => e.threshold === pct && !e.graduated);
    if (nonGrad.length === 0) continue;
    const maxROIs = nonGrad.map(e => e.maxROI).sort((a, b) => a - b);
    const avgMaxROI = maxROIs.reduce((a, b) => a + b, 0) / maxROIs.length;
    const medMaxROI = maxROIs[Math.floor(maxROIs.length / 2)];
    const diedBeforeGrad = nonGrad.filter(e => e.maxROI > 1.0).length;
    log(`  ${pct}%: ${nonGrad.length} non-grad, avg maxROI=${avgMaxROI.toFixed(2)}, median=${medMaxROI.toFixed(2)}, peaked >1x: ${diedBeforeGrad} (${(diedBeforeGrad/nonGrad.length*100).toFixed(1)}%)`);
  }

  log('');
  log('── OPTIMAL THRESHOLD ──');
  // Find threshold with highest EV
  let bestEV = -Infinity;
  let bestPct = 40;
  for (const row of summaryRows) {
    if (row.ev > bestEV) { bestEV = row.ev; bestPct = row.pct; }
  }
  // Also find best risk-adjusted
  let bestRiskAdj = -Infinity;
  let bestRiskPct = 40;
  for (const row of summaryRows) {
    const riskAdj = row.avgDD > 0 ? row.ev / row.avgDD : row.ev;
    if (riskAdj > bestRiskAdj) { bestRiskAdj = riskAdj; bestRiskPct = row.pct; }
  }

  log(`  Best EV: ${bestPct}% (EV = ${bestEV.toFixed(2)})`);
  log(`  Best Risk-Adjusted EV: ${bestRiskPct}% (EV/DD = ${bestRiskAdj.toFixed(2)})`);

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  log('');
  log(`⏱️  Backtest completed in ${elapsed}s`);
  log(`  Total tokens processed: ${processed.toLocaleString()}`);
  log(`  Total entry events: ${entryEvents.length.toLocaleString()}`);
  log('');

  saveProgress();
  await mongoose.disconnect();
  console.log('DONE — results in back_2.txt');
}

main().catch(e => {
  console.error('FATAL:', e.message);
  fs.appendFileSync(OUT, '\nFATAL ERROR: ' + e.message + '\n');
  process.exit(1);
});
