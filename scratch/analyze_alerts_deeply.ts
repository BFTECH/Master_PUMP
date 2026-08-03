import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import DecisionTrace from '../src/models/DecisionTrace';
import Token from '../src/models/Token';
import Alert from '../src/models/Alert';
import FeatureSnapshot from '../src/models/FeatureSnapshot';

function mean(arr: number[]): number {
  return arr.length === 0 ? 0 : arr.reduce((sum, val) => sum + val, 0) / arr.length;
}

function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  if (sorted.length % 2 !== 0) return sorted[half];
  return (sorted[half - 1] + sorted[half]) / 2.0;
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

  // Fetch all FeatureSnapshots with resolved roi24h
  const snapshots = await FeatureSnapshot.find({
    roi24h: { $exists: true, $ne: null }
  }).lean();

  console.log(`Loaded ${snapshots.length} feature snapshots with resolved roi24h.`);

  if (snapshots.length === 0) {
    console.log('No feature snapshots found with resolved roi24h.');
    process.exit(0);
  }

  // Load matching DecisionTraces and Alerts to extract cohort features and regime
  const mints = snapshots.map(s => s.mint);
  const alertIds = snapshots.map(s => s.alertId).filter(Boolean);

  const traces = await DecisionTrace.find({
    $or: [
      { alertId: { $in: alertIds } },
      { token: { $in: mints } }
    ]
  }).lean();

  const alerts = await Alert.find({
    _id: { $in: alertIds }
  }).lean();

  const traceMapByAlertId = new Map(traces.filter(t => t.alertId).map(t => [t.alertId!.toString(), t]));
  const traceMapByMint = new Map(traces.map(t => [t.token, t]));
  const alertMap = new Map(alerts.map(a => [a._id.toString(), a]));

  const data = snapshots.map(snap => {
    let trace = snap.alertId ? traceMapByAlertId.get(snap.alertId.toString()) : null;
    if (!trace) {
      trace = traceMapByMint.get(snap.mint) || null;
    }
    const alert = snap.alertId ? alertMap.get(snap.alertId.toString()) : null;

    const regime = trace?.best?.regime || alert?.scoreSnapshot?.regimeConfidence !== undefined ? 'DECODED' : 'UNKNOWN';
    // If trace has best.regime, use it, else default to NORMAL or read from alert
    const actualRegime = trace?.best?.regime || 'NORMAL';

    return {
      mint: snap.mint,
      alertType: snap.alertType,
      roi24h: snap.roi24h!,
      roi1h: snap.roi1h,
      roi6h: snap.roi6h,
      features: snap.features,
      regime: actualRegime,
      ageMs: trace?.tokenAgeAtDecisionMs || 0,
      liquidity: trace?.liquidityAtDecision || 0,
      buyers: trace?.uniqueBuyersAtDecision || 0,
      marketcapAtAlert: alert?.marketcapAtAlert || trace?.marketcapAtDecision || 0
    };
  });

  // Segment by Alert Type
  const hcData = data.filter(d => d.alertType === 'high_conviction');
  const eaData = data.filter(d => d.alertType === 'early_alpha');

  console.log(`\n======================================================================`);
  console.log(`📈 OVERALL SIGNAL PERFORMANCE SUMMARY`);
  console.log(`======================================================================`);
  
  function printPerformance(label: string, dataset: typeof data) {
    const count = dataset.length;
    const wins = dataset.filter(d => d.roi24h >= 20).length;
    const wr = count > 0 ? (wins / count) * 100 : 0;
    const avgRoi = mean(dataset.map(d => d.roi24h));
    const medRoi = median(dataset.map(d => d.roi24h));
    const avgMc = mean(dataset.map(d => d.marketcapAtAlert));

    console.log(`${label}:`);
    console.log(`  Count:         ${count}`);
    console.log(`  Win Rate (20%): ${wr.toFixed(2)}%`);
    console.log(`  Average ROI:   ${avgRoi.toFixed(2)}%`);
    console.log(`  Median ROI:    ${medRoi.toFixed(2)}%`);
    console.log(`  Average MC:    $${avgMc.toFixed(0)}`);
  }

  printPerformance('HIGH CONVICTION', hcData);
  printPerformance('EARLY ALPHA', eaData);

  // Group by Regime
  const regimes = Array.from(new Set(data.map(d => d.regime)));
  console.log(`\n======================================================================`);
  console.log(`📊 PERFORMANCE BY MARKET REGIME`);
  console.log(`======================================================================`);

  for (const regime of regimes) {
    const regimeData = data.filter(d => d.regime === regime);
    const regimeHc = regimeData.filter(d => d.alertType === 'high_conviction');
    const regimeEa = regimeData.filter(d => d.alertType === 'early_alpha');

    console.log(`\nRegime: ${regime} (n=${regimeData.length})`);
    if (regimeHc.length > 0) {
      printPerformance('  - High Conviction', regimeHc);
    } else {
      console.log('  - High Conviction: No samples');
    }
    if (regimeEa.length > 0) {
      printPerformance('  - Early Alpha', regimeEa);
    } else {
      console.log('  - Early Alpha: No samples');
    }
  }

  // Feature correlations vs ROI24h
  console.log(`\n======================================================================`);
  console.log(`🔬 FEATURE CORRELATIONS VS ROI24H`);
  console.log(`======================================================================`);

  const featuresList = [
    'momentumScore',
    'qualityScore',
    'sustainabilityScore',
    'retention',
    'sellPressure',
    'churn',
    'organicGrowth',
    'devScore',
    'smartMoneyCount',
    'devTrustScore',
    'clusterTrustScore'
  ];

  function printCorrelations(label: string, dataset: typeof data) {
    if (dataset.length < 5) {
      console.log(`\nCorrelations for ${label} (n=${dataset.length}) - Too few samples`);
      return;
    }
    console.log(`\nCorrelations for ${label} (n=${dataset.length}):`);
    console.log(`--------------------------------------------------------------------------------`);
    console.log(`  Feature              | Pearson Corr | Spearman Corr | Mean Value | Median Value`);
    console.log(`--------------------------------------------------------------------------------`);
    const roi = dataset.map(d => d.roi24h);
    for (const feat of featuresList) {
      const vals = dataset.map(d => (d.features as any)[feat] ?? 0);
      const p = pearsonCorrelation(vals, roi);
      const s = spearmanCorrelation(vals, roi);
      const avg = mean(vals);
      const med = median(vals);
      console.log(`  ${feat.padEnd(20)} | ${p.toFixed(4).padStart(12)} | ${s.toFixed(4).padStart(13)} | ${avg.toFixed(4).padStart(10)} | ${med.toFixed(4).padStart(12)}`);
    }
  }

  printCorrelations('ALL SIGNALS', data);
  printCorrelations('HIGH CONVICTION ONLY', hcData);
  printCorrelations('EARLY ALPHA ONLY', eaData);

  // Grouped by Regime Correlations for High Conviction
  for (const regime of regimes) {
    const regimeHc = hcData.filter(d => d.regime === regime);
    if (regimeHc.length >= 5) {
      printCorrelations(`HIGH CONVICTION in regime ${regime}`, regimeHc);
    }
    const regimeEa = eaData.filter(d => d.regime === regime);
    if (regimeEa.length >= 5) {
      printCorrelations(`EARLY ALPHA in regime ${regime}`, regimeEa);
    }
  }

  // Cohort Analysis on resolved snapshots
  console.log(`\n======================================================================`);
  console.log(`👥 COHORT PERFORMANCE ANALYSIS (Key variables at decision time)`);
  console.log(`======================================================================`);

  function analyzeCohort(label: string, filterFn: (d: any) => boolean) {
    const cohortData = data.filter(filterFn);
    const count = cohortData.length;
    if (count === 0) return;
    const wins = cohortData.filter(d => d.roi24h >= 20).length;
    const wr = (wins / count) * 100;
    const avgRoi = mean(cohortData.map(d => d.roi24h));
    const medRoi = median(cohortData.map(d => d.roi24h));
    const hcCount = cohortData.filter(d => d.alertType === 'high_conviction').length;

    console.log(`  ${label.padEnd(25)} | n = ${count.toString().padStart(3)} | HC = ${hcCount.toString().padStart(3)} | WinRate = ${wr.toFixed(1).padStart(5)}% | AvgROI = ${avgRoi.toFixed(1).padStart(6)}% | MedROI = ${medRoi.toFixed(1).padStart(6)}%`);
  }

  console.log('\n--- TOKEN AGE AT SIGNAL ---');
  analyzeCohort('Age < 1m', d => d.ageMs < 60 * 1000);
  analyzeCohort('Age 1m - 3m', d => d.ageMs >= 60 * 1000 && d.ageMs < 180 * 1000);
  analyzeCohort('Age 3m - 5m', d => d.ageMs >= 180 * 1000 && d.ageMs < 300 * 1000);
  analyzeCohort('Age 5m - 10m', d => d.ageMs >= 300 * 1000 && d.ageMs < 600 * 1000);
  analyzeCohort('Age > 10m', d => d.ageMs >= 600 * 1000);

  console.log('\n--- LIQUIDITY AT SIGNAL (SOL) ---');
  analyzeCohort('Liquidity < 10 SOL', d => d.liquidity < 10);
  analyzeCohort('Liquidity 10 - 25 SOL', d => d.liquidity >= 10 && d.liquidity < 25);
  analyzeCohort('Liquidity 25 - 50 SOL', d => d.liquidity >= 25 && d.liquidity < 50);
  analyzeCohort('Liquidity > 50 SOL', d => d.liquidity >= 50);

  console.log('\n--- UNIQUE BUYERS AT SIGNAL ---');
  analyzeCohort('Buyers < 15', d => d.buyers < 15);
  analyzeCohort('Buyers 15 - 30', d => d.buyers >= 15 && d.buyers < 30);
  analyzeCohort('Buyers 30 - 60', d => d.buyers >= 30 && d.buyers < 60);
  analyzeCohort('Buyers > 60', d => d.buyers >= 60);

  console.log('\n======================================================================');
  console.log(`🔍 DIAGNOSING WHY HIGH CONVICTION ALERTS UNDERPERFORM`);
  console.log(`======================================================================`);
  
  // Let's print average values of features for HC vs EA
  console.log('Average Feature Values:');
  console.log('  Feature              | High Conviction | Early Alpha');
  console.log('------------------------------------------------------');
  for (const feat of featuresList) {
    const hcVals = hcData.map(d => (d.features as any)[feat] ?? 0);
    const eaVals = eaData.map(d => (d.features as any)[feat] ?? 0);
    console.log(`  ${feat.padEnd(20)} | ${mean(hcVals).toFixed(4).padStart(15)} | ${mean(eaVals).toFixed(4).padStart(11)}`);
  }

  process.exit(0);
}

run().catch(console.error);
