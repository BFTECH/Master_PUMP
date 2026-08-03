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

function median(arr: number[]): number {
  return getPercentile(arr, 0.50);
}

function getPercentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.floor(sorted.length * p);
  return sorted[Math.min(idx, sorted.length - 1)];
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

  // Pre-calculate toxicity and sigma for snapshots
  console.log('Pre-calculating toxicity and matching DecisionTraces...');
  const snapsWithDetails: any[] = [];
  let processed = 0;
  let traceMatches = 0;

  const mints = snapshots.map(s => s.mint);
  const alertIds = snapshots.map(s => s.alertId).filter(Boolean);

  const traces = await DecisionTrace.find({ token: { $in: mints } }).lean();
  const traceMap = new Map(traces.map(t => [t.token, t]));

  const alerts = await Alert.find({ _id: { $in: alertIds } }).lean();
  const alertMap = new Map(alerts.map(a => [a._id.toString(), a]));

  console.log(`Loaded ${traces.length} matching DecisionTraces and ${alerts.length} alerts from DB.`);

  const tokenDocs = await Token.find({ mint: { $in: mints } }).lean();
  const tokenMap = new Map(tokenDocs.map(t => [t.mint, t]));

  for (const s of snapshots) {
    processed++;
    if (processed % 100 === 0) {
      console.log(`  Processed ${processed}/${snapshots.length}...`);
    }

    const trace = traceMap.get(s.mint);
    if (trace) traceMatches++;

    const alert = s.alertId ? alertMap.get(s.alertId.toString()) : null;

    // Find trades up to snapshot
    const uniqueBuyers = await Trade.distinct('wallet', {
      mint: s.mint,
      timestamp: { $lte: s.timestamp },
      side: 'buy'
    });

    let clusterToxicityScore = 0.35;
    if (uniqueBuyers.length > 0) {
      try {
        const rep = await WalletQualityEngine.evaluateCluster(uniqueBuyers);
        clusterToxicityScore = rep.clusterToxicityScore;
      } catch (err) {}
    }

    // Estimate sigma at snapshot time
    let sigma = 0.05;
    const tokenDoc = tokenMap.get(s.mint);
    if (tokenDoc && tokenDoc.metrics && tokenDoc.metrics.length > 0) {
      const snapTime = s.timestamp.getTime();
      const thirtyMinAgo = snapTime - 30 * 60 * 1000;
      const recentScores = tokenDoc.metrics
        .filter(m => m.timestamp && m.timestamp.getTime() >= thirtyMinAgo && m.timestamp.getTime() <= snapTime)
        .map(m => (m.alphaScore || 0) / 100);

      if (recentScores.length >= 2) {
        const mVal = mean(recentScores);
        const variance = recentScores.reduce((sum, v) => sum + Math.pow(v - mVal, 2), 0) / (recentScores.length - 1);
        sigma = Math.max(0.02, Math.sqrt(variance));
      }
    }

    // Find max observed marketcap in 24 hours
    let maxObservedMc = alert?.marketcapAtAlert || trace?.marketcapAtDecision || 5000;
    if (trace && trace.maxObservedMc > maxObservedMc) {
      maxObservedMc = trace.maxObservedMc;
    } else if (tokenDoc && tokenDoc.metrics) {
      const snapTime = s.timestamp.getTime();
      const twentyFourHoursMs = 24 * 60 * 60 * 1000;
      for (const m of tokenDoc.metrics) {
        if (m.timestamp.getTime() >= snapTime && m.timestamp.getTime() - snapTime <= twentyFourHoursMs) {
          if (m.marketcap > maxObservedMc) {
            maxObservedMc = m.marketcap;
          }
        }
      }
    }

    snapsWithDetails.push({
      ...s,
      clusterToxicityScore,
      sigma,
      maxObservedMc,
      marketcapAtAlert: alert?.marketcapAtAlert || trace?.marketcapAtDecision || 5000,
      trace
    });
  }

  console.log(`DecisionTrace Match Rate: ${(traceMatches / snapshots.length * 100).toFixed(2)}% (${traceMatches}/${snapshots.length})`);

  // ───────────────────────────────────────────────────────────────────────
  // PERCENTILE DISTRIBUTIONS
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 PERCENTILE DISTRIBUTIONS (devTrust, clusterToxicity, sigma)');
  console.log('======================================================================');

  const devTrusts = snapsWithDetails.map(s => s.features.devTrustScore ?? 0);
  const toxicities = snapsWithDetails.map(s => s.clusterToxicityScore ?? 0.35);
  const sigmas = snapsWithDetails.map(s => s.sigma ?? 0.05);

  function printPercentiles(label: string, values: number[]) {
    console.log(`\n${label}:`);
    console.log(`  - P50 (Mediana): ${getPercentile(values, 0.50).toFixed(4)}`);
    console.log(`  - P90:           ${getPercentile(values, 0.90).toFixed(4)}`);
    console.log(`  - P95:           ${getPercentile(values, 0.95).toFixed(4)}`);
    console.log(`  - Max:           ${getPercentile(values, 1.0).toFixed(4)}`);
  }

  printPercentiles('devTrustScore', devTrusts);
  printPercentiles('clusterToxicityScore', toxicities);
  printPercentiles('sigma', sigmas);

  // ───────────────────────────────────────────────────────────────────────
  // LATENCY TO PEAK FOR 94 HISTORICAL HC ALERTS
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 5: LATENCY TO PEAK FOR HISTORICAL HC ALERTS (n=94)');
  console.log('======================================================================');

  const hcSnaps = snapsWithDetails.filter(s => s.alertType === 'high_conviction');
  const ratioValues = [];
  let peakAlreadyPassedCount = 0;

  for (const s of hcSnaps) {
    const initialMc = s.marketcapAtAlert || 5000;
    const maxMc = s.maxObservedMc || initialMc;
    
    // ratio = initialMc / maxMc
    const ratio = maxMc > 0 ? initialMc / maxMc : 1.0;
    ratioValues.push(ratio);

    // If maxMc is close to initialMc or less, or peak already passed is stored in trace
    if (s.trace && s.trace.timeToPeakMs === 0 && s.trace.maxObservedMc > 0 && s.trace.maxObservedMc <= initialMc * 1.05) {
      peakAlreadyPassedCount++;
    }
  }

  console.log(`Average alertMcToPeakRatio (MC_at_alert / max_MC_24h):`);
  console.log(`  - Mean alertMcToPeakRatio:  ${(mean(ratioValues) * 100).toFixed(2)}%`);
  console.log(`  - Median alertMcToPeakRatio: ${(median(ratioValues) * 100).toFixed(2)}%`);
  console.log(`  - P50:                      ${getPercentile(ratioValues, 0.50).toFixed(4)}`);
  console.log(`  - P90:                      ${getPercentile(ratioValues, 0.90).toFixed(4)}`);
  console.log(`  - P95:                      ${getPercentile(ratioValues, 0.95).toFixed(4)}`);
  console.log(`  - Alerts triggered AFTER peak (latencyToPeak <= 0): ${peakAlreadyPassedCount} of ${hcSnaps.length} (${(peakAlreadyPassedCount/hcSnaps.length*100).toFixed(1)}%)`);

  // ───────────────────────────────────────────────────────────────────────
  // FULL SIMULATION COMPARISON TABLE (Baseline vs Optimized)
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 4: FULL SIMULATION COMPARISON TABLE');
  console.log('======================================================================');

  const actualEa = snapsWithDetails.filter(s => s.alertType === 'early_alpha');
  const actualHcWin = hcSnaps.filter(s => s.roi24h! >= 20).length;
  const actualHcWR = hcSnaps.length > 0 ? (actualHcWin / hcSnaps.length) * 100 : 0;
  const actualHcRoi = mean(hcSnaps.map(s => s.roi24h!));
  const actualHcMc = mean(hcSnaps.map(s => s.marketcapAtAlert));
  const actualEaWin = actualEa.filter(s => s.roi24h! >= 20).length;
  const actualEaWR = actualEa.length > 0 ? (actualEaWin / actualEa.length) * 100 : 0;
  const actualFalsePositives = hcSnaps.filter(s => s.roi24h! < 20).length;

  // New Simulation parameters
  const w_mom = 0.20;
  const w_dev = 0.25;
  const w_qual = 0.20;
  const w_sust = 0.35;
  
  // Test two configurations:
  // Config 1: momentumScore >= 0.20 (V2 optimized)
  // Config 2: momentumScore >= 0.08 AND devTrust >= 0.30 AND qualityScore >= 0.95 (Stealth optimized)
  
  function simulateEngine(minMom: number, minDev: number, minQual: number, label: string) {
    const simHc = [];
    
    for (const s of snapsWithDetails) {
      const f = s.features;
      const tox = s.clusterToxicityScore;

      // 1. Calculate momentumQuality
      const momentumQuality = f.momentumScore * (1 - tox);

      // 2. Sell pressure penalty
      const SELL_PRESSURE_CENTER = 0.45;
      const SELL_PRESSURE_STEEPNESS = 10;
      const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(f.sellPressure - SELL_PRESSURE_CENTER) * SELL_PRESSURE_STEEPNESS));
      const pressureMultiplier = 1.0 - sellPressurePenalty;

      // 3. Raw Score
      const rawAlpha = momentumQuality * w_mom + f.qualityScore * w_qual + f.sustainabilityScore * w_sust + f.devTrustScore * w_dev;
      let score = rawAlpha * pressureMultiplier;

      // 4. Cluster Trust penalty only
      const walletQualityDelta = f.clusterTrustScore ?? 0;
      const delta01 = walletQualityDelta / 100;
      if (delta01 < 0) {
        score += delta01;
      }

      // 5. Soft penalties
      if (f.devTrustScore < 0.15) score -= 0.05;
      if (f.sustainabilityScore < 0.90) score -= 0.05;

      score = Math.max(0, Math.min(1.0, score));

      // 6. Volatility penalty: 0.25 * sigma
      const lowerBound = score - 0.25 * s.sigma;

      const meetsHc = 
        lowerBound >= 0.48 &&
        f.momentumScore >= minMom &&
        f.devTrustScore >= minDev &&
        f.qualityScore >= minQual &&
        f.sellPressure <= 0.40;

      if (meetsHc) {
        simHc.push(s);
      }
    }

    const simHcWin = simHc.filter(s => s.roi24h! >= 20).length;
    const simHcWR = simHc.length > 0 ? (simHcWin / simHc.length) * 100 : 0;
    const simHcRoi = mean(simHc.map(s => s.roi24h!));
    const simHcMc = mean(simHc.map(s => s.marketcapAtAlert));
    const simFalsePositives = simHc.filter(s => s.roi24h! < 20).length;

    console.log(`\nSimulación: ${label}`);
    console.log(`  - Count HC alerts:     ${simHc.length}`);
    console.log(`  - HC Win Rate (>=20%): ${simHcWR.toFixed(2)}%`);
    console.log(`  - HC Average ROI:      ${simHcRoi.toFixed(2)}%`);
    console.log(`  - HC Average MC:       $${simHcMc.toFixed(0)}`);
    console.log(`  - False Positives:     ${simFalsePositives}`);
  }

  console.log('\n------------------------------------------------------------');
  console.log('📊 COMPARACIÓN DIRECTA DE MOTORES');
  console.log('------------------------------------------------------------');
  console.log(`Legacy Actual (Baseline):`);
  console.log(`  - Count HC alerts:     ${hcSnaps.length}`);
  console.log(`  - HC Win Rate (>=20%): ${actualHcWR.toFixed(2)}%`);
  console.log(`  - HC Average ROI:      ${actualHcRoi.toFixed(2)}%`);
  console.log(`  - HC Average MC:       $${actualHcMc.toFixed(0)}`);
  console.log(`  - False Positives:     ${actualFalsePositives}`);

  simulateEngine(0.20, 0.15, 0.0, 'Optimizado Shadow (momentumScore >= 0.20, devTrust >= 0.15)');
  simulateEngine(0.08, 0.30, 0.95, 'Stealth Accumulation (momentumScore >= 0.08, devTrust >= 0.30, qualityScore >= 0.95)');

  process.exit(0);
}

run().catch(console.error);
