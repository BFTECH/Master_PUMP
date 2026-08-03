import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';

function mean(arr: number[]): number {
  return arr.length === 0 ? 0 : arr.reduce((sum, val) => sum + val, 0) / arr.length;
}

function trimmedMean(arr: number[], trimPct: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const trimCount = Math.floor(sorted.length * trimPct);
  const trimmed = sorted.slice(trimCount, sorted.length - trimCount);
  return mean(trimmed);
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

// Calculate AUC-ROC
function calculateAUCROC(scores: number[], labels: boolean[]): number {
  const combined = scores.map((score, i) => ({ score, label: labels[i] }))
                         .sort((a, b) => b.score - a.score);
  let numPos = 0;
  let numNeg = 0;
  for (const l of labels) {
    if (l) numPos++;
    else numNeg++;
  }
  if (numPos === 0 || numNeg === 0) return 0.5;
  let tp = 0;
  let fp = 0;
  let lastFp = 0;
  let lastTp = 0;
  let area = 0;
  for (let i = 0; i < combined.length; i++) {
    if (combined[i].label) tp++;
    else fp++;
    if (i === combined.length - 1 || combined[i].score !== combined[i + 1].score) {
      const tpr = tp / numPos;
      const fpr = fp / numNeg;
      const prevTpr = lastTp / numPos;
      const prevFpr = lastFp / numNeg;
      area += (fpr - prevFpr) * (tpr + prevTpr) / 2;
      lastFp = fp;
      lastTp = tp;
    }
  }
  return area;
}

// Calculate AUC-PR (Area Under Precision-Recall Curve)
function calculateAUCPR(scores: number[], labels: boolean[]): number {
  const combined = scores.map((score, i) => ({ score, label: labels[i] }))
                         .sort((a, b) => b.score - a.score);
  let numPos = 0;
  for (const l of labels) {
    if (l) numPos++;
  }
  if (numPos === 0 || combined.length === 0) return 0.0;

  let tp = 0;
  let fp = 0;
  let area = 0;
  let lastRecall = 0;

  for (let i = 0; i < combined.length; i++) {
    if (combined[i].label) {
      tp++;
    } else {
      fp++;
    }
    const recall = tp / numPos;
    const precision = tp / (tp + fp);
    if (recall !== lastRecall) {
      area += (recall - lastRecall) * precision;
      lastRecall = recall;
    }
  }
  return area;
}

// Simple Multivariate Linear Regression to calculate feature importance coefficients
function solveRegression(X: number[][], y: number[]): number[] {
  const n = X.length;
  if (n === 0) return [];
  const k = X[0].length;
  
  // Initialize weights
  let weights = new Array(k).fill(0);
  const lr = 0.01;
  const epochs = 500;

  // Standardization of features
  const means = new Array(k).fill(0);
  const stds = new Array(k).fill(1);
  for (let j = 0; j < k; j++) {
    const col = X.map(row => row[j]);
    means[j] = mean(col);
    const variance = col.reduce((sum, v) => sum + Math.pow(v - means[j], 2), 0) / n;
    stds[j] = Math.sqrt(variance) || 1.0;
  }

  const standardizedX = X.map(row => row.map((v, j) => (v - means[j]) / stds[j]));

  // Standardize target y
  const meanY = mean(y);
  const stdY = Math.sqrt(y.reduce((sum, v) => sum + Math.pow(v - meanY, 2), 0) / n) || 1.0;
  const standardizedY = y.map(v => (v - meanY) / stdY);

  // Gradient Descent
  for (let epoch = 0; epoch < epochs; epoch++) {
    for (let j = 0; j < k; j++) {
      let grad = 0;
      for (let i = 0; i < n; i++) {
        let pred = 0;
        for (let wIdx = 0; wIdx < k; wIdx++) {
          pred += standardizedX[i][wIdx] * weights[wIdx];
        }
        grad += standardizedX[i][j] * (pred - standardizedY[i]);
      }
      weights[j] -= (lr * grad) / n;
    }
  }

  return weights;
}

async function run() {
  await connectDB();
  console.log('Connected to DB.');

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const tokens = await Token.find({
    firstSeenAt: { $lte: oneDayAgo },
    metrics: { $exists: true, $not: { $size: 0 } }
  }).sort({ firstSeenAt: -1 }).limit(15000).lean();

  console.log(`Loaded ${tokens.length} mature tokens from DB.`);

  if (tokens.length === 0) {
    console.log('No mature tokens to analyze.');
    process.exit(0);
  }

  console.log('Pre-processing token metrics and calculating outcomes...');
  const tokensEnriched: any[] = [];
  let processed = 0;

  for (const t of tokens) {
    processed++;
    if (processed % 2000 === 0) {
      console.log(`  Processed ${processed}/${tokens.length}...`);
    }

    const firstM = t.metrics[0];
    const initialMc = Math.max(5000, firstM.marketcap || t.marketcap || 5000); // Clean hygiene: limit to minimum of $5,000 MC
    
    let maxMc = initialMc;
    for (const m of t.metrics) {
      if (m.marketcap > maxMc) {
        maxMc = m.marketcap;
      }
    }

    const lastM = t.metrics[t.metrics.length - 1];
    const lastMc = lastM.marketcap || t.marketcap || 5000;

    const roi24h = ((lastMc - initialMc) / initialMc) * 100;
    const peakRoi = ((maxMc - initialMc) / initialMc) * 100;

    tokensEnriched.push({
      ...t,
      initialMc,
      maxMc,
      peakRoi,
      roi24h
    });
  }

  console.log('\nSimulating tickers tick-by-tick...');
  
  const simLegacy: any[] = [];
  const simShadowA: any[] = [];
  
  const legacyScores: number[] = [];
  const shadowAScores: number[] = [];
  const targetLabels: boolean[] = [];

  const w_mom = 0.20;
  const w_dev = 0.25;
  const w_qual = 0.20;
  const w_sust = 0.35;

  for (const t of tokensEnriched) {
    let triggeredLegacy = false;
    let triggeredA = false;

    const metricsCount = t.metrics.length;
    const isWinner = t.peakRoi >= 20;

    for (let i = 0; i < metricsCount; i++) {
      const m = t.metrics[i];
      const snapTime = m.timestamp.getTime();

      const momentumScore = m.momentumScore ?? 0.10;
      const devTrustScore = t.devTrustScore ?? 0.40;
      const qualityScore = (m.alphaScore ?? 50) / 100;
      const sustainabilityScore = m.sustainabilityScore ?? 0.85;
      const toxicity = t.clusterTrustScore ?? 0.35;

      const momentumQuality = momentumScore * (1 - toxicity);
      const rawAlpha = momentumQuality * w_mom + qualityScore * w_qual + sustainabilityScore * w_sust + devTrustScore * w_dev;
      
      const sellPressure = m.exitPressure ?? 0.30;
      const SELL_PRESSURE_CENTER = 0.45;
      const SELL_PRESSURE_STEEPNESS = 10;
      const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(sellPressure - SELL_PRESSURE_CENTER) * SELL_PRESSURE_STEEPNESS));
      const pressureMultiplier = 1.0 - sellPressurePenalty;

      let score = rawAlpha * pressureMultiplier;
      if (toxicity > 0.45) score -= 0.10;

      if (devTrustScore < 0.15) score -= 0.05;
      if (sustainabilityScore < 0.90) score -= 0.05;

      score = Math.max(0, Math.min(1.0, score));

      let sigma = 0.05;
      if (i >= 2) {
        const slice = t.metrics.slice(Math.max(0, i - 5), i + 1).map((x: any) => (x.alphaScore ?? 50) / 100);
        const mVal = mean(slice);
        const variance = slice.reduce((sum: number, v: number) => sum + Math.pow(v - mVal, 2), 0) / (slice.length - 1);
        sigma = Math.max(0.02, Math.sqrt(variance));
      }

      const lowerBound = score - 0.25 * sigma;

      if (i === metricsCount - 1) {
        legacyScores.push((m.alphaScore ?? 50) / 100);
        shadowAScores.push(score);
        targetLabels.push(isWinner);
      }

      const mcFloor = m.marketcap <= 20000;

      // Legacy trigger
      if (!triggeredLegacy && m.alphaScore && m.alphaScore >= 48 && momentumScore >= 0.35) {
        triggeredLegacy = true;
        let postMax = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postMax) postMax = t.metrics[j].marketcap;
        }
        const exitMc = t.metrics[metricsCount - 1].marketcap || 5000;
        simLegacy.push({ marketcapAtTrigger: Math.max(5000, m.marketcap || 5000), postTriggerMaxMc: postMax, exitMc, triggerDate: t.firstSeenAt });
      }

      // Shadow A trigger
      const meetsHcNew = lowerBound >= 0.48 && momentumScore >= 0.20 && devTrustScore >= 0.15 && mcFloor;
      const meetsEaNew = !meetsHcNew && score >= 0.38 && momentumScore >= 0.15 && devTrustScore >= 0.15 && mcFloor;
      if (!triggeredA && (meetsHcNew || meetsEaNew)) {
        triggeredA = true;
        let postMax = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postMax) postMax = t.metrics[j].marketcap;
        }
        const exitMc = t.metrics[metricsCount - 1].marketcap || 5000;
        simShadowA.push({ marketcapAtTrigger: Math.max(5000, m.marketcap || 5000), postTriggerMaxMc: postMax, exitMc, score, triggerDate: t.firstSeenAt });
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 1: DISTRIBUCIÓN DE ROI COMPLETA
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 1: DISTRIBUCIÓN DE ROI REALIZABLE A 24H (Percentiles)');
  console.log('======================================================================');

  function printRoiPercentiles(label: string, triggers: any[]) {
    const total = triggers.length;
    if (total === 0) {
      console.log(`\n${label}: No triggers.`);
      return;
    }

    const rois = triggers.map(tr => ((tr.exitMc - tr.marketcapAtTrigger) / tr.marketcapAtTrigger) * 100);
    const winRate = (triggers.filter(tr => ((tr.postTriggerMaxMc - tr.marketcapAtTrigger) / tr.marketcapAtTrigger) * 100 >= 20).length / total) * 100;
    
    console.log(`\nMotor: ${label} (n=${total})`);
    console.log(`  - Win Rate:         ${winRate.toFixed(2)}%`);
    console.log(`  - P50 (Mediana):     ${median(rois).toFixed(2)}% ROI`);
    console.log(`  - P75:               ${getPercentile(rois, 0.75).toFixed(2)}% ROI`);
    console.log(`  - P90:               ${getPercentile(rois, 0.90).toFixed(2)}% ROI`);
    console.log(`  - P95:               ${getPercentile(rois, 0.95).toFixed(2)}% ROI`);
    console.log(`  - P99:               ${getPercentile(rois, 0.99).toFixed(2)}% ROI`);
    console.log(`  - P99.9:             ${getPercentile(rois, 0.999).toFixed(2)}% ROI`);
    console.log(`  - Promedio (Mean):   ${mean(rois).toFixed(2)}% ROI`);
    console.log(`  - Trimmed Mean 10%:  ${trimmedMean(rois, 0.10).toFixed(2)}% ROI`);

    function printCappedExpectancy(capValue: number) {
      const capped = rois.map(r => Math.min(capValue, Math.max(-100, r)));
      const wins = capped.filter(r => r > 0);
      const losses = capped.filter(r => r < 0);
      const avgWinner = wins.length > 0 ? mean(wins) : 0;
      const avgLoser = losses.length > 0 ? mean(losses) : 0;
      const wrExit = wins.length / (capped.length || 1);
      const expectancy = wrExit * avgWinner + (1 - wrExit) * avgLoser;
      const grossProfit = wins.reduce((sum, r) => sum + r, 0);
      const grossLoss = Math.abs(losses.reduce((sum, r) => sum + r, 0));
      const pf = grossLoss > 0 ? grossProfit / grossLoss : grossProfit;

      console.log(`    * Capped at ${capValue}% | Expectancy: ${expectancy.toFixed(2)}% | Profit Factor: ${pf.toFixed(2)}`);
    }

    printCappedExpectancy(1000);
    printCappedExpectancy(500);
    printCappedExpectancy(300);
  }

  printRoiPercentiles('Legacy HC', simLegacy);
  printRoiPercentiles('Shadow A (Optimizado Sombra V2)', simShadowA);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 2: AUC-ROC Y AUC-PR
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 2: DESEMPEÑO DE AUC-ROC Y AUC-PR (Precision-Recall)');
  console.log('======================================================================');

  console.log(`Legacy alphaScore:`);
  console.log(`  - AUC-ROC: ${calculateAUCROC(legacyScores, targetLabels).toFixed(4)}`);
  console.log(`  - AUC-PR:  ${calculateAUCPR(legacyScores, targetLabels).toFixed(4)}`);

  console.log(`\nShadow A score:`);
  console.log(`  - AUC-ROC: ${calculateAUCROC(shadowAScores, targetLabels).toFixed(4)}`);
  console.log(`  - AUC-PR:  ${calculateAUCPR(shadowAScores, targetLabels).toFixed(4)}`);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 3: MULTIVARIATE FEATURE IMPORTANCE
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 3: MULTIVARIATE FEATURE IMPORTANCE (Beta Coefficients)');
  console.log('======================================================================');

  const X = tokensEnriched.map(t => [
    t.devTrustScore ?? 0.325,
    t.momentumScore ?? 0.10,
    (t.alphaScore ?? 50) / 100,
    t.sustainabilityScore ?? 0.85
  ]);
  const y = tokensEnriched.map(t => Math.min(500, t.peakRoi)); // Capped target at 500% to ensure stability

  const coefficients = solveRegression(X, y);
  const labels = ['devTrustScore', 'momentumScore', 'qualityScore (alpha)', 'sustainabilityScore'];
  
  console.log('Standardized Beta Coefficients (Relative predictive weight):');
  for (let j = 0; j < coefficients.length; j++) {
    console.log(`  - ${labels[j].padEnd(25)}: ${coefficients[j].toFixed(4)}`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 4: TEMPORAL CONSISTENCY
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 4: TEMPORAL CONSISTENCY (Win Rate y Expectancy por Día)');
  console.log('======================================================================');

  function analyzeTemporal(triggers: any[], label: string) {
    const groups: Record<string, any[]> = {};
    for (const tr of triggers) {
      const day = tr.triggerDate.toISOString().split('T')[0];
      if (!groups[day]) groups[day] = [];
      groups[day].push(tr);
    }

    console.log(`\nTemporal Consistency for ${label}:`);
    console.log('------------------------------------------------------------');
    console.log('  Date       | Triggers | Win Rate (peak >=20%) | Expectancy (Capped 500%)');
    console.log('------------------------------------------------------------');
    for (const day of Object.keys(groups).sort()) {
      const gr = groups[day];
      const count = gr.length;
      const wins = gr.filter(tr => ((tr.postTriggerMaxMc - tr.marketcapAtTrigger) / tr.marketcapAtTrigger) * 100 >= 20).length;
      const wr = (wins / count) * 100;
      const cappedRois = gr.map(tr => {
        const roi = ((tr.exitMc - tr.marketcapAtTrigger) / tr.marketcapAtTrigger) * 100;
        return Math.min(500, Math.max(-100, roi));
      });
      const expectancy = mean(cappedRois);
      console.log(`  ${day} | ${count.toString().padStart(8)} | ${wr.toFixed(2).padStart(20)}% | ${expectancy.toFixed(2).padStart(22)}%`);
    }
  }

  analyzeTemporal(simLegacy, 'Legacy HC');
  analyzeTemporal(simShadowA, 'Shadow A');

  process.exit(0);
}

run().catch(console.error);
