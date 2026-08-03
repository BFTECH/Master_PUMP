import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import FeatureSnapshot from '../src/models/FeatureSnapshot';
import DecisionTrace from '../src/models/DecisionTrace';
import Token from '../src/models/Token';
import Alert from '../src/models/Alert';
import Trade from '../src/models/Trade';
import { WalletQualityEngine } from '../src/engines/reputation/WalletQualityEngine';

function mean(arr: number[]): number {
  return arr.length === 0 ? 0 : arr.reduce((sum, val) => sum + val, 0) / arr.length;
}

function getPercentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.floor(sorted.length * p);
  return sorted[Math.min(idx, sorted.length - 1)];
}

function median(arr: number[]): number {
  return getPercentile(arr, 0.50);
}

function pearsonCorrelation(x: number[], y: number[]): number {
  const n = x.length;
  if (n === 0) return 0;
  const meanX = mean(x);
  const meanY = mean(y);
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - meanX;
    const dy = y[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX === 0 || denY === 0) return 0;
  return num / Math.sqrt(denX * denY);
}

function getRanks(arr: number[]): number[] {
  const sorted = arr.map((val, idx) => ({ val, idx })).sort((a, b) => a.val - b.val);
  const ranks = new Array(arr.length);
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j < sorted.length && sorted[j].val === sorted[i].val) {
      j++;
    }
    const avgRank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) {
      ranks[sorted[k].idx] = avgRank;
    }
    i = j;
  }
  return ranks;
}

function spearmanCorrelation(x: number[], y: number[]): number {
  const ranksX = getRanks(x);
  const ranksY = getRanks(y);
  return pearsonCorrelation(ranksX, ranksY);
}

async function run() {
  await connectDB();
  console.log('Connected to DB.');

  const snapshots = await FeatureSnapshot.find({
    roi24h: { $exists: true, $ne: null }
  }).lean();

  console.log(`Loaded ${snapshots.length} feature snapshots with resolved roi24h.`);

  if (snapshots.length === 0) {
    console.log('No snapshots to analyze.');
    process.exit(0);
  }

  // Pre-calculate toxicity, age, slope, and timeToPeak for each snapshot
  console.log('Enriching snapshot records with detailed token and metrics history...');
  const snapsWithDetails: any[] = [];
  let processed = 0;

  const mints = snapshots.map(s => s.mint);
  const tokenDocs = await Token.find({ mint: { $in: mints } }).lean();
  const tokenMap = new Map(tokenDocs.map(t => [t.mint, t]));

  const alerts = await Alert.find({ _id: { $in: snapshots.map(s => s.alertId).filter(Boolean) } }).lean();
  const alertMap = new Map(alerts.map(a => [a._id.toString(), a]));

  for (const s of snapshots) {
    processed++;
    if (processed % 100 === 0) {
      console.log(`  Processed ${processed}/${snapshots.length}...`);
    }

    const tokenDoc = tokenMap.get(s.mint);
    const alert = s.alertId ? alertMap.get(s.alertId.toString()) : null;

    const initialMc = alert?.marketcapAtAlert || 5000;
    const snapTime = s.timestamp.getTime();

    // 1. Calculate token age at alert (minutes)
    let tokenAgeMin = 0;
    if (tokenDoc && tokenDoc.firstSeenAt) {
      tokenAgeMin = (snapTime - tokenDoc.firstSeenAt.getTime()) / (60 * 1000);
    }

    // 2. Calculate walletDispersionSlope at alert time
    let walletDispersionSlope = 0;
    if (tokenDoc && tokenDoc.metrics && tokenDoc.metrics.length > 0) {
      // Find metric closest to snapshot timestamp
      let closestIdx = 0;
      let minDiff = Math.abs(tokenDoc.metrics[0].timestamp.getTime() - snapTime);
      
      for (let i = 0; i < tokenDoc.metrics.length; i++) {
        const diff = Math.abs(tokenDoc.metrics[i].timestamp.getTime() - snapTime);
        if (diff < minDiff) {
          minDiff = diff;
          closestIdx = i;
        }
      }

      // Calculate slope using prev metric if available
      if (closestIdx > 0) {
        const latestM = tokenDoc.metrics[closestIdx];
        const prevM = tokenDoc.metrics[closestIdx - 1];
        const timeDiff = (latestM.timestamp.getTime() - prevM.timestamp.getTime()) / 1000; // seconds
        if (timeDiff > 0) {
          walletDispersionSlope = (latestM.holders - prevM.holders) / timeDiff;
        }
      }
    }

    // 3. Find timeToPeakMs and maxObservedMc in 24 hours
    let maxMc = initialMc;
    let peakTimestamp = snapTime;

    if (tokenDoc && tokenDoc.metrics) {
      const twentyFourHoursMs = 24 * 60 * 60 * 1000;
      for (const m of tokenDoc.metrics) {
        const ageSinceAlert = m.timestamp.getTime() - snapTime;
        if (ageSinceAlert >= 0 && ageSinceAlert <= twentyFourHoursMs) {
          if (m.marketcap > maxMc) {
            maxMc = m.marketcap;
            peakTimestamp = m.timestamp.getTime();
          }
        }
      }
    }

    const timeToPeakMin = (peakTimestamp - snapTime) / (60 * 1000);

    snapsWithDetails.push({
      ...s,
      tokenAgeMin,
      walletDispersionSlope,
      timeToPeakMin,
      maxMc,
      marketcapAtAlert: initialMc
    });
  }

  console.log('Enrichment complete. Generating reports...\n');

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 1: CORRELACIÓN marketcapAtAlert VS ROI24h
  // ───────────────────────────────────────────────────────────────────────
  console.log('======================================================================');
  console.log('📊 REPORT 1: CORRELACIÓN marketcapAtAlert VS ROI24h');
  console.log('======================================================================');

  const mcs = snapsWithDetails.map(s => s.marketcapAtAlert);
  const rois = snapsWithDetails.map(s => s.roi24h!);

  console.log(`Correlación Global (n=${snapsWithDetails.length}):`);
  console.log(`  - Pearson correlation:  ${pearsonCorrelation(mcs, rois).toFixed(4)}`);
  console.log(`  - Spearman correlation: ${spearmanCorrelation(mcs, rois).toFixed(4)}`);

  const mcBuckets = [
    { name: 'Under $10k', filter: (mc: number) => mc < 10000 },
    { name: '$10k - $20k', filter: (mc: number) => mc >= 10000 && mc < 20000 },
    { name: '$20k - $40k', filter: (mc: number) => mc >= 20000 && mc < 40000 },
    { name: '$40k - $80k', filter: (mc: number) => mc >= 40000 && mc < 80000 },
    { name: '$80k - $150k', filter: (mc: number) => mc >= 80000 && mc < 150000 },
    { name: '$150k+', filter: (mc: number) => mc >= 150000 }
  ];

  console.log('\nRendimiento por Buckets de Market Cap al Alertar:');
  console.log('------------------------------------------------------------');
  console.log('  Bucket       | Samples | Avg ROI24h | Win Rate (>=20%)');
  console.log('------------------------------------------------------------');
  for (const b of mcBuckets) {
    const bucketSnaps = snapsWithDetails.filter(s => b.filter(s.marketcapAtAlert));
    const count = bucketSnaps.length;
    const avgRoi = count > 0 ? mean(bucketSnaps.map(s => s.roi24h!)) : 0;
    const wins = bucketSnaps.filter(s => s.roi24h! >= 20).length;
    const wr = count > 0 ? (wins / count) * 100 : 0;
    
    console.log(`  ${b.name.padEnd(14)} | ${count.toString().padStart(7)} | ${avgRoi.toFixed(2).padStart(9)}% | ${wr.toFixed(2).padStart(15)}%`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 2: DISTRIBUCIÓN timeToPeakMin PARA MOONSHOTS
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 2: DISTRIBUCIÓN DE TIEMPO AL PICO PARA MOONSHOTS');
  console.log('======================================================================');

  // Define Moonshot: ROI24h >= 100% or ROI24h >= 20% (to have significant sample size)
  const moonshots = snapsWithDetails.filter(s => s.roi24h! >= 100);
  console.log(`Moonshots analizados (ROI >= 100%): ${moonshots.length} muestras.`);

  if (moonshots.length > 0) {
    const peakTimes = moonshots.map(s => s.timeToPeakMin);
    
    console.log(`Distribución de tiempo al pico (en minutos):`);
    console.log(`  - Promedio:          ${mean(peakTimes).toFixed(1)} minutos`);
    console.log(`  - P50 (Mediana):     ${median(peakTimes).toFixed(1)} minutos`);
    console.log(`  - P90:               ${getPercentile(peakTimes, 0.90).toFixed(1)} minutos`);
    console.log(`  - P95:               ${getPercentile(peakTimes, 0.95).toFixed(1)} minutos`);
    console.log(`  - Máximo:            ${getPercentile(peakTimes, 1.0).toFixed(1)} minutos`);

    // Let's bucket timeToPeak for Moonshots
    const peakBuckets = [
      { name: '0 - 15 min', filter: (t: number) => t <= 15 },
      { name: '15 - 60 min', filter: (t: number) => t > 15 && t <= 60 },
      { name: '1 - 6 horas', filter: (t: number) => t > 60 && t <= 360 },
      { name: '6 - 12 horas', filter: (t: number) => t > 360 && t <= 720 },
      { name: '12 - 24 horas', filter: (t: number) => t > 720 }
    ];

    console.log('\nDistribución porcentual por tiempos al pico:');
    for (const b of peakBuckets) {
      const count = peakTimes.filter(b.filter).length;
      console.log(`  - ${b.name.padEnd(15)}: ${count} muestras (${((count / moonshots.length) * 100).toFixed(1)}%)`);
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 3: walletDispersionSlope CONTRA ROI
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 3: walletDispersionSlope VS ROI24h');
  console.log('======================================================================');

  const slopes = snapsWithDetails.map(s => s.walletDispersionSlope);
  console.log(`Correlación Global (n=${snapsWithDetails.length}):`);
  console.log(`  - Pearson correlation:  ${pearsonCorrelation(slopes, rois).toFixed(4)}`);
  console.log(`  - Spearman correlation: ${spearmanCorrelation(slopes, rois).toFixed(4)}`);

  const slopeBuckets = [
    { name: 'Negative / Flat (<=0)', filter: (s: number) => s <= 0 },
    { name: 'Very Low (0 - 0.1/s)', filter: (s: number) => s > 0 && s <= 0.1 },
    { name: 'Low (0.1 - 0.5/s)', filter: (s: number) => s > 0.1 && s <= 0.5 },
    { name: 'Medium (0.5 - 1.0/s)', filter: (s: number) => s > 0.5 && s <= 1.0 },
    { name: 'High (1.0 - 5.0/s)', filter: (s: number) => s > 1.0 && s <= 5.0 },
    { name: 'Extreme (5.0+/s)', filter: (s: number) => s > 5.0 }
  ];

  console.log('\nRendimiento por Buckets de walletDispersionSlope (holders ganados/sec):');
  console.log('------------------------------------------------------------');
  console.log('  Bucket       | Samples | Avg ROI24h | Win Rate (>=20%)');
  console.log('------------------------------------------------------------');
  for (const b of slopeBuckets) {
    const bucketSnaps = snapsWithDetails.filter(s => b.filter(s.walletDispersionSlope));
    const count = bucketSnaps.length;
    const avgRoi = count > 0 ? mean(bucketSnaps.map(s => s.roi24h!)) : 0;
    const wins = bucketSnaps.filter(s => s.roi24h! >= 20).length;
    const wr = count > 0 ? (wins / count) * 100 : 0;
    
    console.log(`  ${b.name.padEnd(24)} | ${count.toString().padStart(7)} | ${avgRoi.toFixed(2).padStart(9)}% | ${wr.toFixed(2).padStart(15)}%`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 4: MATRIZ BIDIMENSIONAL DevTrust × Momentum VS ROI
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 4: MATRIZ BIDIMENSIONAL (DevTrust × Momentum vs ROI)');
  console.log('======================================================================');

  // DevTrust: Low (< 0.35) vs High (>= 0.35)
  // Momentum: Low (< 0.15) vs Med (0.15 - 0.30) vs High (> 0.30)
  
  const matrixCells = [
    { dev: 'Low DevTrust (<0.35)', mom: 'Low Momentum (<0.15)', devFilter: (d: number) => d < 0.35, momFilter: (m: number) => m < 0.15 },
    { dev: 'Low DevTrust (<0.35)', mom: 'Med Momentum (0.15-0.30)', devFilter: (d: number) => d < 0.35, momFilter: (m: number) => m >= 0.15 && m <= 0.30 },
    { dev: 'Low DevTrust (<0.35)', mom: 'High Momentum (>0.30)', devFilter: (d: number) => d < 0.35, momFilter: (m: number) => m > 0.30 },
    { dev: 'High DevTrust (>=0.35)', mom: 'Low Momentum (<0.15)', devFilter: (d: number) => d >= 0.35, momFilter: (m: number) => m < 0.15 },
    { dev: 'High DevTrust (>=0.35)', mom: 'Med Momentum (0.15-0.30)', devFilter: (d: number) => d >= 0.35, momFilter: (m: number) => m >= 0.15 && m <= 0.30 },
    { dev: 'High DevTrust (>=0.35)', mom: 'High Momentum (>0.30)', devFilter: (d: number) => d >= 0.35, momFilter: (m: number) => m > 0.30 }
  ];

  console.log('----------------------------------------------------------------------------------------------------');
  console.log('  DevTrust Category       | Momentum Category        | Samples | Avg ROI24h | Win Rate (>=20%)');
  console.log('----------------------------------------------------------------------------------------------------');
  for (const cell of matrixCells) {
    const cellSnaps = snapsWithDetails.filter(
      s => cell.devFilter(s.features.devTrustScore) && cell.momFilter(s.features.momentumScore)
    );
    const count = cellSnaps.length;
    const avgRoi = count > 0 ? mean(cellSnaps.map(s => s.roi24h!)) : 0;
    const wins = cellSnaps.filter(s => s.roi24h! >= 20).length;
    const wr = count > 0 ? (wins / count) * 100 : 0;

    console.log(`  ${cell.dev.padEnd(25)} | ${cell.mom.padEnd(25)} | ${count.toString().padStart(7)} | ${avgRoi.toFixed(2).padStart(9)}% | ${wr.toFixed(2).padStart(15)}%`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 5: tokenAgeAtAlert VS ROI
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 5: tokenAgeAtAlert VS ROI24h');
  console.log('======================================================================');

  const ages = snapsWithDetails.map(s => s.tokenAgeMin);
  console.log(`Correlación Global (n=${snapsWithDetails.length}):`);
  console.log(`  - Pearson correlation:  ${pearsonCorrelation(ages, rois).toFixed(4)}`);
  console.log(`  - Spearman correlation: ${spearmanCorrelation(ages, rois).toFixed(4)}`);

  const ageBuckets = [
    { name: '0 - 2 min', filter: (t: number) => t < 2 },
    { name: '2 - 5 min', filter: (t: number) => t >= 2 && t < 5 },
    { name: '5 - 10 min', filter: (t: number) => t >= 5 && t < 10 },
    { name: '10 - 20 min', filter: (t: number) => t >= 10 && t < 20 },
    { name: '20 - 40 min', filter: (t: number) => t >= 20 && t < 40 },
    { name: '40 - 60 min', filter: (t: number) => t >= 40 && t < 60 },
    { name: '60 min+', filter: (t: number) => t >= 60 }
  ];

  console.log('\nRendimiento por Edad del Token al Alertar:');
  console.log('------------------------------------------------------------');
  console.log('  Bucket       | Samples | Avg ROI24h | Win Rate (>=20%)');
  console.log('------------------------------------------------------------');
  for (const b of ageBuckets) {
    const bucketSnaps = snapsWithDetails.filter(s => b.filter(s.tokenAgeMin));
    const count = bucketSnaps.length;
    const avgRoi = count > 0 ? mean(bucketSnaps.map(s => s.roi24h!)) : 0;
    const wins = bucketSnaps.filter(s => s.roi24h! >= 20).length;
    const wr = count > 0 ? (wins / count) * 100 : 0;
    
    console.log(`  ${b.name.padEnd(14)} | ${count.toString().padStart(7)} | ${avgRoi.toFixed(2).padStart(9)}% | ${wr.toFixed(2).padStart(15)}%`);
  }

  process.exit(0);
}

run().catch(console.error);
