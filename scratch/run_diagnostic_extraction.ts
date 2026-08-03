import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import DecisionTrace, { RejectReason } from '../src/models/DecisionTrace';
import Token from '../src/models/Token';
import Alert from '../src/models/Alert';
import FeatureSnapshot from '../src/models/FeatureSnapshot';
import AnalyticsReport from '../src/models/AnalyticsReport';

// Correlation helpers
function mean(arr: number[]): number {
  return arr.reduce((sum, val) => sum + val, 0) / arr.length;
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
  console.log('Connecting to MongoDB...');
  await connectDB();
  console.log('Connected to MongoDB.');

  // 1. Check AnalyticsReports
  console.log('\n=======================================');
  console.log('1. ANALYZING DAILY REPORTS FROM CRON');
  console.log('=======================================');
  const reports = await AnalyticsReport.find().sort({ timestamp: -1 }).limit(5).lean();
  console.log(`Found ${reports.length} daily reports in AnalyticsReport collection.`);
  for (const report of reports) {
    console.log(`\nReport Timestamp: ${report.timestamp.toISOString()}`);
    console.log(`Metrics:`, JSON.stringify(report.metrics, null, 2));
    console.log(`Content Snippet (first 1000 chars):`);
    console.log(report.reportContent.slice(0, 1000) + '...\n');
  }

  // 2. Fetch all decision traces with roi24h resolved
  console.log('\n=======================================');
  console.log('2. FETCHING DECISION TRACES FOR CORRELATIONS');
  console.log('=======================================');
  const traces = await DecisionTrace.find({
    roi24h: { $exists: true, $ne: null }
  }).lean();

  console.log(`Found ${traces.length} resolved decision traces (with roi24h).`);

  if (traces.length === 0) {
    console.log('No decision traces with roi24h found. Checking all decision traces to see if some have needsRoiResolution = false');
    const allTracesCount = await DecisionTrace.countDocuments();
    const needsRoiCount = await DecisionTrace.countDocuments({ needsRoiResolution: true });
    console.log(`Total DecisionTraces in DB: ${allTracesCount}`);
    console.log(`DecisionTraces needing ROI resolution: ${needsRoiCount}`);
  }

  // Let's group traces by MarketRegime
  const tracesByRegime: Record<string, any[]> = {};
  
  // Also load related tokens for sustainabilityScore mapping if needed
  const tokenMints = traces.map(t => t.token);
  const tokens = await Token.find({ mint: { $in: tokenMints } }).lean();
  const tokenMap = new Map(tokens.map(t => [t.mint, t]));

  for (const trace of traces) {
    const regime = trace.best?.regime || 'UNKNOWN';
    if (!tracesByRegime[regime]) {
      tracesByRegime[regime] = [];
    }
    
    // Find closest sustainabilityScore from token metrics
    const tokenDoc = tokenMap.get(trace.token);
    let sustainabilityScore = 0;
    if (tokenDoc && tokenDoc.metrics && tokenDoc.metrics.length > 0) {
      // Find metric closest to best snapshot timestamp
      const bestTime = trace.best.timestamp.getTime();
      let closestMetric = tokenDoc.metrics[0];
      let minDiff = Math.abs(closestMetric.timestamp.getTime() - bestTime);
      for (const m of tokenDoc.metrics) {
        const diff = Math.abs(m.timestamp.getTime() - bestTime);
        if (diff < minDiff) {
          minDiff = diff;
          closestMetric = m;
        }
      }
      sustainabilityScore = closestMetric.sustainabilityScore ?? tokenDoc.sustainabilityScore ?? 0;
    } else if (tokenDoc) {
      sustainabilityScore = tokenDoc.sustainabilityScore ?? 0;
    }

    tracesByRegime[regime].push({
      ...trace,
      sustainabilityScore
    });
  }

  console.log('\nRegimes distribution of resolved traces:');
  for (const regime of Object.keys(tracesByRegime)) {
    console.log(`  - ${regime}: ${tracesByRegime[regime].length} traces`);
  }

  // Calculate correlations per regime
  for (const regime of Object.keys(tracesByRegime)) {
    const regimeTraces = tracesByRegime[regime];
    if (regimeTraces.length < 5) {
      console.log(`\nRegime ${regime} has too few traces (${regimeTraces.length}) for reliable correlation.`);
      continue;
    }

    console.log(`\n📊 CORRELATIONS FOR MARKET REGIME: ${regime} (n=${regimeTraces.length})`);
    
    const subscores = {
      momentumScore: regimeTraces.map(t => t.best.features.momentumScore),
      qualityScore: regimeTraces.map(t => t.best.features.qualityScore),
      sustainabilityScore: regimeTraces.map(t => t.sustainabilityScore),
      socialScore: regimeTraces.map(t => t.best.features.socialScore),
      liquidityScore: regimeTraces.map(t => t.best.features.liquidityScore)
    };

    const roi = regimeTraces.map(t => t.roi24h);

    console.log('--------------------------------------------------------------------------------');
    console.log('  Subscore              | Pearson Corr | Spearman Corr | Mean Value');
    console.log('--------------------------------------------------------------------------------');
    for (const [name, values] of Object.entries(subscores)) {
      const p = pearsonCorrelation(values, roi);
      const s = spearmanCorrelation(values, roi);
      const meanVal = mean(values);
      console.log(`  ${name.padEnd(21)} | ${p.toFixed(4).padStart(12)} | ${s.toFixed(4).padStart(13)} | ${meanVal.toFixed(4).padStart(10)}`);
    }
  }

  // 3. Analyzing False Positives and False Negatives (Missed Opportunities)
  console.log('\n=======================================');
  console.log('3. FALSE POSITIVES / FALSE NEGATIVES ANALYSIS');
  console.log('=======================================');

  // Let's define:
  // - High Conviction Alert: Trace highestSignalReached = 'high'
  // - Winner: roi24h >= 20%
  // - False Positive: High Conviction Alert generated but roi24h < 20%
  // - True Positive: High Conviction Alert generated and roi24h >= 20%
  // - False Negative (Missed Opportunity): No High Conviction Alert generated (highestSignalReached is 'early' or 'none') but roi24h >= 20% AND finalOutcome was survived/winner/moonshot OR maxObservedRoi24h >= 20%
  
  const resolvedTraces = traces;
  const hcTraces = resolvedTraces.filter(t => t.highestSignalReached === 'high');
  const eaTraces = resolvedTraces.filter(t => t.highestSignalReached === 'early');
  const noneTraces = resolvedTraces.filter(t => t.highestSignalReached === 'none');

  const winHc = hcTraces.filter(t => (t.roi24h ?? 0) >= 20);
  const loseHc = hcTraces.filter(t => (t.roi24h ?? 0) < 20);
  const winRateHc = hcTraces.length > 0 ? (winHc.length / hcTraces.length) * 100 : 0;

  const winEa = eaTraces.filter(t => (t.roi24h ?? 0) >= 20);
  const loseEa = eaTraces.filter(t => (t.roi24h ?? 0) < 20);
  const winRateEa = eaTraces.length > 0 ? (winEa.length / eaTraces.length) * 100 : 0;

  console.log(`High Conviction Signals (HC):`);
  console.log(`  - Total HC Alerts: ${hcTraces.length}`);
  console.log(`  - Winners (ROI >= 20%): ${winHc.length}`);
  console.log(`  - Losers (ROI < 20%): ${loseHc.length} (False Positives)`);
  console.log(`  - HC Win Rate: ${winRateHc.toFixed(2)}%`);
  console.log(`  - HC Average ROI: ${mean(hcTraces.map(t => t.roi24h ?? 0)).toFixed(2)}%`);

  console.log(`\nEarly Signals (EA):`);
  console.log(`  - Total EA Alerts: ${eaTraces.length}`);
  console.log(`  - Winners (ROI >= 20%): ${winEa.length}`);
  console.log(`  - Losers (ROI < 20%): ${loseEa.length}`);
  console.log(`  - EA Win Rate: ${winRateEa.toFixed(2)}%`);
  console.log(`  - EA Average ROI: ${mean(eaTraces.map(t => t.roi24h ?? 0)).toFixed(2)}%`);

  // Analyze Missed Opportunities (False Negatives)
  // Let's look at all resolved traces that were NOT HC but had roi24h >= 20%
  const missedOpps = resolvedTraces.filter(t => t.highestSignalReached !== 'high' && (t.roi24h ?? 0) >= 20);
  console.log(`\nMissed Opportunities (ROI >= 20% but no High Conviction alert): ${missedOpps.length}`);
  
  // Sort missed opportunities by roi24h descending
  const topMissed = [...missedOpps].sort((a, b) => (b.roi24h ?? 0) - (a.roi24h ?? 0)).slice(0, 15);
  console.log('\nTop 15 Missed Opportunities (ordered by ROI24h):');
  console.log('----------------------------------------------------------------------------------------------------');
  console.log('  Symbol   | Mint       | ROI24h | MaxMC  | SignalReached | Reject Reasons at Best Score');
  console.log('----------------------------------------------------------------------------------------------------');
  for (const t of topMissed) {
    const tokenDoc = tokenMap.get(t.token);
    const symbol = tokenDoc?.symbol || 'N/A';
    const rejectReasons = t.best?.rejectReasons || [];
    console.log(`  ${symbol.padEnd(8)} | ${t.token.slice(0,8)}.. | ${(t.roi24h ?? 0).toFixed(1).padStart(5)}% | ${(t.maxObservedMc / 1000).toFixed(1).padStart(5)}k | ${t.highestSignalReached.padEnd(13)} | [${rejectReasons.join(', ')}]`);
  }

  // Gates analysis for missed opportunities: what blocked them?
  const gateBlocks: Record<string, number> = {};
  const featureDeficits: Record<string, number[]> = {};

  missedOpps.forEach(t => {
    const rejectReasons = t.best?.rejectReasons || [];
    rejectReasons.forEach(r => {
      gateBlocks[r] = (gateBlocks[r] || 0) + 1;
    });

    const tokenDoc = tokenMap.get(t.token);
    if (tokenDoc && tokenDoc.lastRejection) {
      const lr = tokenDoc.lastRejection;
      if (lr.stage === 'promising_to_high_conviction') {
        const key = lr.primaryReason;
        if (!featureDeficits[key]) featureDeficits[key] = [];
        featureDeficits[key].push(lr.deficit);
      }
    }
  });

  console.log('\nGate Rejections blocking Missed Opportunities (at best score):');
  for (const [gate, count] of Object.entries(gateBlocks)) {
    console.log(`  - ${gate}: ${count} times (${((count / missedOpps.length) * 100).toFixed(1)}% of missed opps)`);
  }

  console.log('\nAverage Deficits for primary rejections at Promising -> High Conviction:');
  for (const [feat, deficits] of Object.entries(featureDeficits)) {
    console.log(`  - ${feat}: mean deficit = ${mean(deficits).toFixed(4)} (n=${deficits.length})`);
  }

  // 4. Analyzing Cohorts Behavior
  console.log('\n=======================================');
  console.log('4. COHORT ANALYSIS (Key variables at decision time)');
  console.log('=======================================');

  // Cohorts:
  // 1. tokenAgeAtDecisionMs
  // 2. liquidityAtDecision
  // 3. uniqueBuyersAtDecision
  
  // Let's bucket them and compute win rate and average ROI
  async function analyzeCohortBucket(
    bucketName: string,
    filterFn: (t: any) => boolean
  ) {
    const bucketTraces = resolvedTraces.filter(filterFn);
    const count = bucketTraces.length;
    if (count === 0) {
      console.log(`  Cohort: ${bucketName} (n=0) - N/A`);
      return;
    }
    const win = bucketTraces.filter(t => (t.roi24h ?? 0) >= 20).length;
    const wr = (win / count) * 100;
    const avgRoi = mean(bucketTraces.map(t => t.roi24h ?? 0));
    const alertedHc = bucketTraces.filter(t => t.highestSignalReached === 'high').length;
    const alertRateHc = (alertedHc / count) * 100;

    console.log(`  Cohort: ${bucketName.padEnd(30)} | n = ${count.toString().padStart(4)} | WinRate = ${wr.toFixed(1).padStart(5)}% | AvgROI = ${avgRoi.toFixed(1).padStart(6)}% | HC Alerted = ${alertRateHc.toFixed(1).padStart(5)}%`);
  }

  console.log('\n--- TOKEN AGE COHORTS ---');
  await analyzeCohortBucket('Age < 1 min', t => t.tokenAgeAtDecisionMs < 60 * 1000);
  await analyzeCohortBucket('Age 1 to 3 min', t => t.tokenAgeAtDecisionMs >= 60 * 1000 && t.tokenAgeAtDecisionMs < 3 * 60 * 1000);
  await analyzeCohortBucket('Age 3 to 5 min', t => t.tokenAgeAtDecisionMs >= 3 * 60 * 1000 && t.tokenAgeAtDecisionMs < 5 * 60 * 1000);
  await analyzeCohortBucket('Age 5 to 10 min', t => t.tokenAgeAtDecisionMs >= 5 * 60 * 1000 && t.tokenAgeAtDecisionMs < 10 * 60 * 1000);
  await analyzeCohortBucket('Age 10 to 30 min', t => t.tokenAgeAtDecisionMs >= 10 * 60 * 1000 && t.tokenAgeAtDecisionMs < 30 * 60 * 1000);
  await analyzeCohortBucket('Age > 30 min', t => t.tokenAgeAtDecisionMs >= 30 * 60 * 1000);

  console.log('\n--- LIQUIDITY COHORTS (SOL) ---');
  await analyzeCohortBucket('Liquidity < 5 SOL', t => t.liquidityAtDecision < 5);
  await analyzeCohortBucket('Liquidity 5 to 10 SOL', t => t.liquidityAtDecision >= 5 && t.liquidityAtDecision < 10);
  await analyzeCohortBucket('Liquidity 10 to 20 SOL', t => t.liquidityAtDecision >= 10 && t.liquidityAtDecision < 20);
  await analyzeCohortBucket('Liquidity 20 to 50 SOL', t => t.liquidityAtDecision >= 20 && t.liquidityAtDecision < 50);
  await analyzeCohortBucket('Liquidity > 50 SOL', t => t.liquidityAtDecision >= 50);

  console.log('\n--- UNIQUE BUYERS COHORTS ---');
  await analyzeCohortBucket('Buyers < 10', t => t.uniqueBuyersAtDecision < 10);
  await analyzeCohortBucket('Buyers 10 to 20', t => t.uniqueBuyersAtDecision >= 10 && t.uniqueBuyersAtDecision < 20);
  await analyzeCohortBucket('Buyers 20 to 50', t => t.uniqueBuyersAtDecision >= 20 && t.uniqueBuyersAtDecision < 50);
  await analyzeCohortBucket('Buyers 50 to 100', t => t.uniqueBuyersAtDecision >= 50 && t.uniqueBuyersAtDecision < 100);
  await analyzeCohortBucket('Buyers > 100', t => t.uniqueBuyersAtDecision >= 100);

  // 5. Check FeatureSnapshot details for alerts directly
  console.log('\n=======================================');
  console.log('5. ANALYSIS OF EMITTED ALERTS (FeatureSnapshot)');
  console.log('=======================================');
  const snaps = await FeatureSnapshot.find().lean();
  console.log(`Found ${snaps.length} feature snapshots.`);
  if (snaps.length > 0) {
    const snapsHc = snaps.filter(s => s.alertType === 'high_conviction');
    const snapsEa = snaps.filter(s => s.alertType === 'early_alpha');
    console.log(`  - High Conviction snaps: ${snapsHc.length}`);
    console.log(`  - Early Alpha snaps: ${snapsEa.length}`);
    
    // Pearson/Spearman correlation for High Conviction snaps
    const hcSnapsWithRoi = snapsHc.filter(s => s.roi24h !== undefined && s.roi24h !== null);
    console.log(`  - High Conviction snaps with roi24h: ${hcSnapsWithRoi.length}`);
    if (hcSnapsWithRoi.length >= 5) {
      console.log('\n📊 CORRELATIONS FOR EMITTED HIGH CONVICTION ALERTS (FeatureSnapshot):');
      const roiSnaps = hcSnapsWithRoi.map(s => s.roi24h!);
      const metricsList = [
        'momentumScore', 'qualityScore', 'sustainabilityScore', 'retention', 
        'sellPressure', 'churn', 'organicGrowth', 'devScore', 'smartMoneyCount',
        'devTrustScore', 'clusterTrustScore'
      ];
      
      console.log('-----------------------------------------------------------------');
      console.log('  Metric                | Pearson Corr | Spearman Corr | Mean Value');
      console.log('-----------------------------------------------------------------');
      for (const name of metricsList) {
        const values = hcSnapsWithRoi.map(s => (s.features as any)[name] ?? 0);
        const p = pearsonCorrelation(values, roiSnaps);
        const s = spearmanCorrelation(values, roiSnaps);
        const mVal = mean(values);
        console.log(`  ${name.padEnd(21)} | ${p.toFixed(4).padStart(12)} | ${s.toFixed(4).padStart(13)} | ${mVal.toFixed(4).padStart(10)}`);
      }
    }
  }

  process.exit(0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
