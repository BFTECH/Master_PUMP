import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import FeatureSnapshot from '../src/models/FeatureSnapshot';
import DecisionTrace from '../src/models/DecisionTrace';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';
import { WalletQualityEngine } from '../src/engines/reputation/WalletQualityEngine';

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

async function run() {
  await connectDB();
  console.log('Connected to DB.');

  // 1. Fetch feature snapshots
  const snapshots = await FeatureSnapshot.find({
    roi24h: { $exists: true, $ne: null }
  }).lean();

  console.log(`Loaded ${snapshots.length} feature snapshots with resolved roi24h.`);

  if (snapshots.length === 0) {
    console.log('No snapshots to analyze.');
    process.exit(0);
  }

  // 2. Pre-calculate clusterToxicityScore for each snapshot to enable the user's suggested momentumQuality formula
  console.log('Pre-calculating cluster toxicity scores for alerts...');
  const snapsWithToxicity: any[] = [];
  let processed = 0;
  
  for (const s of snapshots) {
    processed++;
    if (processed % 100 === 0) {
      console.log(`  Processed ${processed}/${snapshots.length}...`);
    }

    // Find trades for this token up to the snapshot time
    const uniqueBuyers = await Trade.distinct('wallet', {
      mint: s.mint,
      timestamp: { $lte: s.timestamp },
      side: 'buy'
    });

    let clusterToxicityScore = 0.35; // default fallback
    if (uniqueBuyers.length > 0) {
      try {
        const rep = await WalletQualityEngine.evaluateCluster(uniqueBuyers);
        clusterToxicityScore = rep.clusterToxicityScore;
      } catch (err) {
        // use default fallback
      }
    }

    snapsWithToxicity.push({
      ...s,
      clusterToxicityScore
    });
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 1: DISTRIBUTION OF devTrustScore
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 1: devTrustScore DISTRIBUTION');
  console.log('======================================================================');
  
  const devTrustBuckets = [
    { name: '0.0 - 0.1', min: 0.0, max: 0.1 },
    { name: '0.1 - 0.2', min: 0.1, max: 0.2 },
    { name: '0.2 - 0.3', min: 0.2, max: 0.3 },
    { name: '0.3 - 0.4', min: 0.3, max: 0.4 },
    { name: '0.4 - 0.5', min: 0.4, max: 0.5 },
    { name: '0.5 - 0.6', min: 0.5, max: 0.6 },
    { name: '0.6 - 1.0', min: 0.6, max: 1.0 }
  ];

  console.log('------------------------------------------------------------');
  console.log('  Bucket     | Samples | Avg ROI24h | Win Rate (>=20%)');
  console.log('------------------------------------------------------------');
  for (const b of devTrustBuckets) {
    const bucketSnaps = snapsWithToxicity.filter(
      s => s.features.devTrustScore >= b.min && s.features.devTrustScore < b.max
    );
    const count = bucketSnaps.length;
    const avgRoi = count > 0 ? mean(bucketSnaps.map(s => s.roi24h!)) : 0;
    const wins = bucketSnaps.filter(s => s.roi24h! >= 20).length;
    const wr = count > 0 ? (wins / count) * 100 : 0;
    
    console.log(`  ${b.name.padEnd(10)} | ${count.toString().padStart(7)} | ${avgRoi.toFixed(2).padStart(9)}% | ${wr.toFixed(2).padStart(15)}%`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 2: CURVA DE MOMENTUM
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 2: CURVA DE MOMENTUM (ROI vs momentumScore)');
  console.log('======================================================================');

  const momentumBuckets = [
    { name: '0.0 - 0.1', min: 0.0, max: 0.1 },
    { name: '0.1 - 0.2', min: 0.1, max: 0.2 },
    { name: '0.2 - 0.3', min: 0.2, max: 0.3 },
    { name: '0.3 - 0.4', min: 0.3, max: 0.4 },
    { name: '0.4 - 0.5', min: 0.4, max: 0.5 },
    { name: '0.5 - 0.6', min: 0.5, max: 0.6 },
    { name: '0.6 - 0.7', min: 0.6, max: 0.7 },
    { name: '0.7 - 0.8', min: 0.7, max: 0.8 },
    { name: '0.8 - 1.0', min: 0.8, max: 1.0 }
  ];

  console.log('------------------------------------------------------------');
  console.log('  Bucket     | Samples | Avg ROI24h | Win Rate (>=20%)');
  console.log('------------------------------------------------------------');
  for (const b of momentumBuckets) {
    const bucketSnaps = snapsWithToxicity.filter(
      s => s.features.momentumScore >= b.min && s.features.momentumScore < b.max
    );
    const count = bucketSnaps.length;
    const avgRoi = count > 0 ? mean(bucketSnaps.map(s => s.roi24h!)) : 0;
    const wins = bucketSnaps.filter(s => s.roi24h! >= 20).length;
    const wr = count > 0 ? (wins / count) * 100 : 0;
    
    console.log(`  ${b.name.padEnd(10)} | ${count.toString().padStart(7)} | ${avgRoi.toFixed(2).padStart(9)}% | ${wr.toFixed(2).padStart(15)}%`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 3: MOONSHOT LEAKAGE RATE FOR PROPOSED HARD GATES
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 3: MOONSHOT LEAKAGE RATE (Filtros Fuertes)');
  console.log('======================================================================');

  // Define Moonshot: ROI24h >= 100% or ROI24h >= 300%
  const moonshots100 = snapsWithToxicity.filter(s => s.roi24h! >= 100);
  const moonshots300 = snapsWithToxicity.filter(s => s.roi24h! >= 300);

  console.log(`Total Moonshots in Dataset:`);
  console.log(`  - ROI >= 100%: ${moonshots100.length} samples`);
  console.log(`  - ROI >= 300%: ${moonshots300.length} samples`);

  function testLeakage(label: string, moonshots: any[]) {
    const total = moonshots.length;
    if (total === 0) return;
    
    const lostDev = moonshots.filter(s => s.features.devTrustScore < 0.15).length;
    const lostSust = moonshots.filter(s => s.features.sustainabilityScore < 0.90).length;
    const lostBoth = moonshots.filter(s => s.features.devTrustScore < 0.15 && s.features.sustainabilityScore < 0.90).length;
    const lostEither = moonshots.filter(s => s.features.devTrustScore < 0.15 || s.features.sustainabilityScore < 0.90).length;

    console.log(`\nLeakage for ${label} (n=${total}):`);
    console.log(`  - devTrust < 0.15:       ${lostDev} lost (${((lostDev/total)*100).toFixed(1)}%)`);
    console.log(`  - sustainability < 0.90: ${lostSust} lost (${((lostSust/total)*100).toFixed(1)}%)`);
    console.log(`  - BOTH filters failed:   ${lostBoth} lost (${((lostBoth/total)*100).toFixed(1)}%)`);
    console.log(`  - EITHER filter failed:  ${lostEither} lost (${((lostEither/total)*100).toFixed(1)}%)`);
  }

  testLeakage('ROI >= 100%', moonshots100);
  testLeakage('ROI >= 300%', moonshots300);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 4: MISSED OPPORTUNITIES ANALYSIS (Non-alerted tokens in DecisionTrace)
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 4: MISSED OPPORTUNITIES (highestSignalReached == none & ROI >= 200%)');
  console.log('======================================================================');

  // Let's resolve the ROI of non-alerted traces using Token metrics
  console.log('Scanning DecisionTraces to find missed opportunities (takes 10-15s)...');
  const allTraces = await DecisionTrace.find({
    highestSignalReached: 'none'
  }).limit(2000).lean(); // limit to 2000 for quick execution

  const tokenMints = allTraces.map(t => t.token);
  const tokenDocs = await Token.find({ mint: { $in: tokenMints } }).lean();
  const tokenMap = new Map(tokenDocs.map(t => [t.mint, t]));

  const missedOpportunities = [];
  for (const trace of allTraces) {
    const tokenDoc = tokenMap.get(trace.token);
    if (!tokenDoc || !tokenDoc.metrics || tokenDoc.metrics.length === 0) continue;

    const initialMc = trace.marketcapAtDecision || 1000;
    const launchTime = trace.first.timestamp.getTime();

    // Find the 24h marketcap from metrics
    const twentyFourHoursMs = 24 * 60 * 60 * 1000;
    let closestMetric = tokenDoc.metrics[0];
    let minDiff = Math.abs(closestMetric.timestamp.getTime() - (launchTime + twentyFourHoursMs));
    let maxMc = initialMc;

    for (const m of tokenDoc.metrics) {
      const diff = Math.abs(m.timestamp.getTime() - (launchTime + twentyFourHoursMs));
      if (diff < minDiff) {
        minDiff = diff;
        closestMetric = m;
      }
      if (m.timestamp.getTime() - launchTime <= twentyFourHoursMs) {
        if (m.marketcap > maxMc) {
          maxMc = m.marketcap;
        }
      }
    }

    const roi24h = ((closestMetric.marketcap - initialMc) / initialMc) * 100;
    const maxRoi24h = ((maxMc - initialMc) / initialMc) * 100;

    if (maxRoi24h >= 200 && initialMc >= 500) {
      // Find devTrustScore and sustainabilityScore at decision
      const devTrust = tokenDoc.devTrustScore ?? 0.10;
      const sustainability = tokenDoc.sustainabilityScore ?? 0.50;
      const momentum = trace.best.features.momentumScore ?? 0;
      const quality = trace.best.features.qualityScore ?? 0;

      missedOpportunities.push({
        mint: trace.token,
        symbol: tokenDoc.symbol,
        roi24h,
        maxRoi24h,
        devTrust,
        momentum,
        quality,
        sustainability
      });
    }
  }

  console.log(`Found ${missedOpportunities.length} missed opportunities (ROI >= 200% but signal == none).`);
  if (missedOpportunities.length > 0) {
    const avgDevTrust = mean(missedOpportunities.map(m => m.devTrust));
    const avgMomentum = mean(missedOpportunities.map(m => m.momentum));
    const avgQuality = mean(missedOpportunities.map(m => m.quality));
    const avgSust = mean(missedOpportunities.map(m => m.sustainability));

    console.log('\nAverage Feature values for Missed Opportunities:');
    console.log(`  - devTrustScore:       ${avgDevTrust.toFixed(4)}`);
    console.log(`  - momentumScore:       ${avgMomentum.toFixed(4)}`);
    console.log(`  - qualityScore:        ${avgQuality.toFixed(4)}`);
    console.log(`  - sustainabilityScore: ${avgSust.toFixed(4)}`);

    console.log('\nTop 10 Missed Opportunities detailed:');
    console.log('-------------------------------------------------------------------------');
    console.log('  Symbol   | Max ROI24h | devTrust | momentum | quality | sustainability');
    console.log('-------------------------------------------------------------------------');
    missedOpportunities.slice(0, 10).forEach(m => {
      console.log(`  ${m.symbol.padEnd(8)} | ${m.maxRoi24h.toFixed(1).padStart(9)}% | ${m.devTrust.toFixed(3).padStart(8)} | ${m.momentum.toFixed(3).padStart(8)} | ${m.quality.toFixed(3).padStart(7)} | ${m.sustainability.toFixed(3).padStart(14)}`);
    });
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 5: FULL SIMULATION OF NEW SCORING
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 5: FULL SIMULATION OF NEW SCORING');
  console.log('======================================================================');

  // Let's load DecisionTrace to match marketcapAtDecision for MC averages
  const alertIds = snapsWithToxicity.map(s => s.alertId).filter(Boolean);
  const matchedTraces = await DecisionTrace.find({
    $or: [
      { alertId: { $in: alertIds } },
      { token: { $in: snapsWithToxicity.map(s => s.mint) } }
    ]
  }).lean();

  const traceMapByAlertId = new Map(matchedTraces.filter(t => t.alertId).map(t => [t.alertId!.toString(), t]));
  const traceMapByMint = new Map(matchedTraces.map(t => [t.token, t]));

  // Baseline Metrics (Actual)
  const actualHc = snapsWithToxicity.filter(s => s.alertType === 'high_conviction');
  const actualEa = snapsWithToxicity.filter(s => s.alertType === 'early_alpha');

  const actualHcWin = actualHc.filter(s => s.roi24h! >= 20).length;
  const actualHcWR = actualHc.length > 0 ? (actualHcWin / actualHc.length) * 100 : 0;
  const actualHcRoi = mean(actualHc.map(s => s.roi24h!));
  const actualHcMc = mean(actualHc.map(s => {
    const t = s.alertId ? traceMapByAlertId.get(s.alertId.toString()) : traceMapByMint.get(s.mint);
    return t?.marketcapAtDecision || 0;
  }));
  const actualEaWin = actualEa.filter(s => s.roi24h! >= 20).length;
  const actualEaWR = actualEa.length > 0 ? (actualEaWin / actualEa.length) * 100 : 0;

  // New Scoring Engine Simulation
  // User's recommended settings:
  // - w_mom = 0.20, w_dev = 0.25, w_qual = 0.20, w_sust = 0.35
  // - momentumQuality = momentumScore * (1 - clusterToxicityScore)
  // - Soft penalties:
  //   if (devTrustScore < 0.15) score -= 0.05
  //   if (sustainabilityScore < 0.90) score -= 0.05
  // - Only cluster quality penalty (no positive boost)
  // - sigmaMultiplier = 0.25 (User suggested testing 0.25)
  // - hcThreshold = 0.48
  
  const w_mom = 0.20;
  const w_dev = 0.25;
  const w_qual = 0.20;
  const w_sust = 0.35;
  const hcThreshold = 0.48;
  const eaThreshold = 0.32;
  const sigmaMul = 0.25;

  const simHc = [];
  const simEa = [];

  for (const s of snapsWithToxicity) {
    const f = s.features;
    const tox = s.clusterToxicityScore;

    // Calculate user's momentumQuality
    const momentumQuality = f.momentumScore * (1 - tox);

    // Calculate sell pressure penalty
    const SELL_PRESSURE_CENTER = 0.45;
    const SELL_PRESSURE_STEEPNESS = 10;
    const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(f.sellPressure - SELL_PRESSURE_CENTER) * SELL_PRESSURE_STEEPNESS));
    const pressureMultiplier = 1.0 - sellPressurePenalty;

    // Raw score using momentumQuality
    const rawAlpha = momentumQuality * w_mom + f.qualityScore * w_qual + f.sustainabilityScore * w_sust + f.devTrustScore * w_dev;
    let score = rawAlpha * pressureMultiplier;

    // Apply walletQualityDelta (clusterTrustScore in FeatureSnapshot) - penalty only
    const walletQualityDelta = f.clusterTrustScore ?? 0;
    const delta01 = walletQualityDelta / 100;
    if (delta01 < 0) {
      score += delta01;
    }

    // Apply user's recommended soft penalties
    if (f.devTrustScore < 0.15) {
      score -= 0.05;
    }
    if (f.sustainabilityScore < 0.90) {
      score -= 0.05;
    }

    score = Math.max(0, Math.min(1.0, score));

    // Uncertainty penalty lower bound
    const sigma = 0.05;
    const lowerBound = score - sigmaMul * sigma;

    // Check HC gates
    const meetsHc = 
      lowerBound >= hcThreshold &&
      f.momentumScore >= 0.20 &&
      f.sellPressure <= 0.40; // soft guardrail

    // Check EA gates
    const meetsEa = 
      !meetsHc &&
      score >= eaThreshold &&
      f.momentumScore >= 0.15;

    if (meetsHc) {
      simHc.push(s);
    } else if (meetsEa) {
      simEa.push(s);
    }
  }

  // Calculate simulated metrics
  const simHcWin = simHc.filter(s => s.roi24h! >= 20).length;
  const simHcWR = simHc.length > 0 ? (simHcWin / simHc.length) * 100 : 0;
  const simHcRoi = mean(simHc.map(s => s.roi24h!));
  const simHcMc = mean(simHc.map(s => {
    const t = s.alertId ? traceMapByAlertId.get(s.alertId.toString()) : traceMapByMint.get(s.mint);
    return t?.marketcapAtDecision || 0;
  }));

  const simEaWin = simEa.filter(s => s.roi24h! >= 20).length;
  const simEaWR = simEa.length > 0 ? (simEaWin / simEa.length) * 100 : 0;

  const simFalsePositives = simHc.filter(s => s.roi24h! < 20).length;
  const actualFalsePositives = actualHc.filter(s => s.roi24h! < 20).length;

  // Precision@10: Win rate of the top 10 highest scoring alerts
  // Wait, let's sort HC by simulated raw score and compute win rate of top 10
  const simHcSorted = [...simHc].sort((a, b) => {
    const rawA = a.features.momentumScore * w_mom + a.features.qualityScore * w_qual + a.features.sustainabilityScore * w_sust + a.features.devTrustScore * w_dev;
    const rawB = b.features.momentumScore * w_mom + b.features.qualityScore * w_qual + b.features.sustainabilityScore * w_sust + b.features.devTrustScore * w_dev;
    return rawB - rawA;
  });
  const simP10 = simHcSorted.slice(0, 10);
  const simP10Win = simP10.filter(s => s.roi24h! >= 20).length;
  const simP10WR = simP10.length > 0 ? (simP10Win / simP10.length) * 100 : 0;

  const actualHcSorted = [...actualHc].sort((a, b) => b.finalScore - a.finalScore);
  const actualP10 = actualHcSorted.slice(0, 10);
  const actualP10Win = actualP10.filter(s => s.roi24h! >= 20).length;
  const actualP10WR = actualP10.length > 0 ? (actualP10Win / actualP10.length) * 100 : 0;

  console.log('\n------------------------------------------------------------');
  console.log('  Métrica                | Actual (Baseline) | Nuevo (Simulado)');
  console.log('------------------------------------------------------------');
  console.log(`  HC Count               | ${actualHc.length.toString().padStart(17)} | ${simHc.length.toString().padStart(16)}`);
  console.log(`  HC Win Rate            | ${actualHcWR.toFixed(2).padStart(16)}% | ${simHcWR.toFixed(2).padStart(15)}%`);
  console.log(`  HC ROI Avg             | ${actualHcRoi.toFixed(2).padStart(16)}% | ${simHcRoi.toFixed(2).padStart(15)}%`);
  console.log(`  HC MC Avg              | $${actualHcMc.toFixed(0).padStart(15)} | $${simHcMc.toFixed(0).padStart(14)}`);
  console.log(`  EA Win Rate            | ${actualEaWR.toFixed(2).padStart(16)}% | ${simEaWR.toFixed(2).padStart(15)}%`);
  console.log(`  False Positives        | ${actualFalsePositives.toString().padStart(17)} | ${simFalsePositives.toString().padStart(16)}`);
  console.log(`  Precision@10           | ${actualP10WR.toFixed(2).padStart(16)}% | ${simP10WR.toFixed(2).padStart(15)}%`);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 6: REGIME ANALYSIS FOR devTrustScore PERFORMANCE
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 6: devTrustScore PERFORMANCE BY MARKET REGIME');
  console.log('======================================================================');

  // Group by regime (using DecisionTraces for matching)
  const regimeData: Record<string, any[]> = {};
  for (const s of snapsWithToxicity) {
    const t = s.alertId ? traceMapByAlertId.get(s.alertId.toString()) : traceMapByMint.get(s.mint);
    const regime = t?.best?.regime || 'NORMAL';
    if (!regimeData[regime]) regimeData[regime] = [];
    regimeData[regime].push(s);
  }

  for (const regime of Object.keys(regimeData)) {
    const rSnaps = regimeData[regime];
    const devHigh = rSnaps.filter(s => s.features.devTrustScore >= 0.15);
    const devLow = rSnaps.filter(s => s.features.devTrustScore < 0.15);

    console.log(`\nRegime ${regime} (n=${rSnaps.length}):`);
    
    if (devHigh.length > 0) {
      const avg = mean(devHigh.map(s => s.roi24h!));
      const wins = devHigh.filter(s => s.roi24h! >= 20).length;
      console.log(`  - devTrust >= 0.15: n=${devHigh.length} | AvgROI=${avg.toFixed(2)}% | WR=${((wins/devHigh.length)*100).toFixed(2)}%`);
    } else {
      console.log(`  - devTrust >= 0.15: No samples`);
    }

    if (devLow.length > 0) {
      const avg = mean(devLow.map(s => s.roi24h!));
      const wins = devLow.filter(s => s.roi24h! >= 20).length;
      console.log(`  - devTrust < 0.15:  n=${devLow.length} | AvgROI=${avg.toFixed(2)}% | WR=${((wins/devLow.length)*100).toFixed(2)}%`);
    } else {
      console.log(`  - devTrust < 0.15:  No samples`);
    }
  }

  process.exit(0);
}

run().catch(console.error);
