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

// Calculate AUC (Area Under Curve) for binary classification
function calculateAUC(scores: number[], labels: boolean[]): number {
  const n = scores.length;
  if (n === 0) return 0.5;
  
  // Combine scores and labels and sort descending by score
  const combined = scores.map((score, i) => ({ score, label: labels[i] }))
                         .sort((a, b) => b.score - a.score);
                         
  let numPos = 0;
  let numNeg = 0;
  for (const label of labels) {
    if (label) numPos++;
    else numNeg++;
  }
  
  if (numPos === 0 || numNeg === 0) return 0.5;
  
  let tp = 0;
  let fp = 0;
  let lastFp = 0;
  let lastTp = 0;
  let area = 0;
  
  for (let i = 0; i < combined.length; i++) {
    if (combined[i].label) {
      tp++;
    } else {
      fp++;
    }
    
    // If the next score is different, calculate the area step
    if (i === combined.length - 1 || combined[i].score !== combined[i + 1].score) {
      const tpr = tp / numPos;
      const fpr = fp / numNeg;
      const prevTpr = lastTp / numPos;
      const prevFpr = lastFp / numNeg;
      
      // Trapezoidal area step
      area += (fpr - prevFpr) * (tpr + prevTpr) / 2;
      lastFp = fp;
      lastTp = tp;
    }
  }
  
  return area;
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

  // Pre-process and enrich token list
  console.log('Pre-processing token metrics and calculating outcomes...');
  const tokensEnriched: any[] = [];
  let processed = 0;

  for (const t of tokens) {
    processed++;
    if (processed % 2000 === 0) {
      console.log(`  Processed ${processed}/${tokens.length}...`);
    }

    const firstM = t.metrics[0];
    const initialMc = firstM.marketcap || t.marketcap || 5000;
    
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

  // ───────────────────────────────────────────────────────────────────────
  // SIMULACIÓN TICK-BY-TICK PARA TODOS LOS MOTORES
  // ───────────────────────────────────────────────────────────────────────
  console.log('\nSimulating tickers tick-by-tick...');
  
  const simLegacy: any[] = [];
  const simShadowA: any[] = [];
  
  // Features lists for AUC calculation
  const legacyScores: number[] = [];
  const shadowAScores: number[] = [];
  const targetLabels: boolean[] = [];

  // Ablation datasets
  const simNoDev: any[] = [];
  const simNoMom: any[] = [];
  const simNoQual: any[] = [];
  const simNoSust: any[] = [];
  const simNoTox: any[] = [];

  for (const t of tokensEnriched) {
    let triggeredLegacy = false;
    let triggeredA = false;
    
    let triggeredNoDev = false;
    let triggeredNoMom = false;
    let triggeredNoQual = false;
    let triggeredNoSust = false;
    let triggeredNoTox = false;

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

      const sellPressure = m.exitPressure ?? 0.30;
      const SELL_PRESSURE_CENTER = 0.45;
      const SELL_PRESSURE_STEEPNESS = 10;
      const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(sellPressure - SELL_PRESSURE_CENTER) * SELL_PRESSURE_STEEPNESS));
      const pressureMultiplier = 1.0 - sellPressurePenalty;

      // Extract sigma
      let sigma = 0.05;
      if (i >= 2) {
        const slice = t.metrics.slice(Math.max(0, i - 5), i + 1).map((x: any) => (x.alphaScore ?? 50) / 100);
        const mVal = mean(slice);
        const variance = slice.reduce((sum: number, v: number) => sum + Math.pow(v - mVal, 2), 0) / (slice.length - 1);
        sigma = Math.max(0.02, Math.sqrt(variance));
      }

      // Helper function to calculate score under custom weights
      function calcScore(w_m: number, w_q: number, w_s: number, w_d: number, useTox: boolean) {
        const momQuality = useTox ? momentumScore * (1 - toxicity) : momentumScore;
        const raw = momQuality * w_m + qualityScore * w_q + sustainabilityScore * w_s + devTrustScore * w_d;
        let sc = raw * pressureMultiplier;
        if (useTox && toxicity > 0.45) sc -= 0.10;
        if (devTrustScore < 0.15) sc -= 0.05;
        if (sustainabilityScore < 0.90) sc -= 0.05;
        return Math.max(0, Math.min(1.0, sc));
      }

      // Normal parameters
      const scoreA = calcScore(0.20, 0.20, 0.35, 0.25, true);
      const lowerBound = scoreA - 0.25 * sigma;

      // Record for AUC
      if (i === metricsCount - 1) {
        legacyScores.push((m.alphaScore ?? 50) / 100);
        shadowAScores.push(scoreA);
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
        simLegacy.push({ marketcapAtTrigger: m.marketcap || 5000, postTriggerMaxMc: postMax, exitMc: t.metrics[metricsCount - 1].marketcap || 5000 });
      }

      // Shadow A trigger
      const meetsHcNew = lowerBound >= 0.48 && momentumScore >= 0.20 && devTrustScore >= 0.15 && mcFloor;
      const meetsEaNew = !meetsHcNew && scoreA >= 0.38 && momentumScore >= 0.15 && devTrustScore >= 0.15 && mcFloor;
      if (!triggeredA && (meetsHcNew || meetsEaNew)) {
        triggeredA = true;
        let postMax = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postMax) postMax = t.metrics[j].marketcap;
        }
        simShadowA.push({ marketcapAtTrigger: m.marketcap || 5000, postTriggerMaxMc: postMax, exitMc: t.metrics[metricsCount - 1].marketcap || 5000, score: scoreA });
      }

      // ABLATIONS
      // 1. Quitar devTrust (weights: mom 0.25, qual 0.25, sust 0.50, dev 0.0)
      const scoreNoDev = calcScore(0.25, 0.25, 0.50, 0.0, true);
      const lowerBoundNoDev = scoreNoDev - 0.25 * sigma;
      const meetsHcNoDev = lowerBoundNoDev >= 0.48 && momentumScore >= 0.20 && mcFloor;
      const meetsEaNoDev = !meetsHcNoDev && scoreNoDev >= 0.38 && momentumScore >= 0.15 && mcFloor;
      if (!triggeredNoDev && (meetsHcNoDev || meetsEaNoDev)) {
        triggeredNoDev = true;
        let postMax = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postMax) postMax = t.metrics[j].marketcap;
        }
        simNoDev.push({ marketcapAtTrigger: m.marketcap || 5000, postTriggerMaxMc: postMax, exitMc: t.metrics[metricsCount - 1].marketcap || 5000 });
      }

      // 2. Quitar momentum (weights: mom 0.0, qual 0.25, sust 0.45, dev 0.30)
      const scoreNoMom = calcScore(0.0, 0.25, 0.45, 0.30, true);
      const lowerBoundNoMom = scoreNoMom - 0.25 * sigma;
      const meetsHcNoMom = lowerBoundNoMom >= 0.48 && devTrustScore >= 0.15 && mcFloor;
      const meetsEaNoMom = !meetsHcNoMom && scoreNoMom >= 0.38 && devTrustScore >= 0.15 && mcFloor;
      if (!triggeredNoMom && (meetsHcNoMom || meetsEaNoMom)) {
        triggeredNoMom = true;
        let postMax = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postMax) postMax = t.metrics[j].marketcap;
        }
        simNoMom.push({ marketcapAtTrigger: m.marketcap || 5000, postTriggerMaxMc: postMax, exitMc: t.metrics[metricsCount - 1].marketcap || 5000 });
      }

      // 3. Quitar qualityScore (weights: mom 0.25, qual 0.0, sust 0.45, dev 0.30)
      const scoreNoQual = calcScore(0.25, 0.0, 0.45, 0.30, true);
      const lowerBoundNoQual = scoreNoQual - 0.25 * sigma;
      const meetsHcNoQual = lowerBoundNoQual >= 0.48 && momentumScore >= 0.20 && devTrustScore >= 0.15 && mcFloor;
      const meetsEaNoQual = !meetsHcNoQual && scoreNoQual >= 0.38 && momentumScore >= 0.15 && devTrustScore >= 0.15 && mcFloor;
      if (!triggeredNoQual && (meetsHcNoQual || meetsEaNoQual)) {
        triggeredNoQual = true;
        let postMax = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postMax) postMax = t.metrics[j].marketcap;
        }
        simNoQual.push({ marketcapAtTrigger: m.marketcap || 5000, postTriggerMaxMc: postMax, exitMc: t.metrics[metricsCount - 1].marketcap || 5000 });
      }

      // 4. Quitar sustainabilityScore (weights: mom 0.30, qual 0.30, sust 0.0, dev 0.40)
      const scoreNoSust = calcScore(0.30, 0.30, 0.0, 0.40, true);
      const lowerBoundNoSust = scoreNoSust - 0.25 * sigma;
      const meetsHcNoSust = lowerBoundNoSust >= 0.48 && momentumScore >= 0.20 && devTrustScore >= 0.15 && mcFloor;
      const meetsEaNoSust = !meetsHcNoSust && scoreNoSust >= 0.38 && momentumScore >= 0.15 && devTrustScore >= 0.15 && mcFloor;
      if (!triggeredNoSust && (meetsHcNoSust || meetsEaNoSust)) {
        triggeredNoSust = true;
        let postMax = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postMax) postMax = t.metrics[j].marketcap;
        }
        simNoSust.push({ marketcapAtTrigger: m.marketcap || 5000, postTriggerMaxMc: postMax, exitMc: t.metrics[metricsCount - 1].marketcap || 5000 });
      }

      // 5. Quitar toxicity (use raw momentum, weights: mom 0.20, qual 0.20, sust 0.35, dev 0.25, useTox = false)
      const scoreNoTox = calcScore(0.20, 0.20, 0.35, 0.25, false);
      const lowerBoundNoTox = scoreNoTox - 0.25 * sigma;
      const meetsHcNoTox = lowerBoundNoTox >= 0.48 && momentumScore >= 0.20 && devTrustScore >= 0.15 && mcFloor;
      const meetsEaNoTox = !meetsHcNoTox && scoreNoTox >= 0.38 && momentumScore >= 0.15 && devTrustScore >= 0.15 && mcFloor;
      if (!triggeredNoTox && (meetsHcNoTox || meetsEaNoTox)) {
        triggeredNoTox = true;
        let postMax = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postMax) postMax = t.metrics[j].marketcap;
        }
        simNoTox.push({ marketcapAtTrigger: m.marketcap || 5000, postTriggerMaxMc: postMax, exitMc: t.metrics[metricsCount - 1].marketcap || 5000 });
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT: CAPPED EXPECTANCY & PROFIT FACTOR
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 1: EXPECTANCY Y PROFIT FACTOR CAPADOS (Resistente a Outliers)');
  console.log('======================================================================');

  function evaluateCappedPerformance(label: string, triggers: any[]) {
    const total = triggers.length;
    if (total === 0) {
      console.log(`\n${label}: No triggers.`);
      return;
    }

    const uncappedExitRois = triggers.map(tr => ((tr.exitMc - tr.marketcapAtTrigger) / tr.marketcapAtTrigger) * 100);
    const winRate = (triggers.filter(tr => ((tr.postTriggerMaxMc - tr.marketcapAtTrigger) / tr.marketcapAtTrigger) * 100 >= 20).length / total) * 100;
    const medianRoi = median(uncappedExitRois);
    const trimmed10Roi = trimmedMean(uncappedExitRois, 0.10);

    function printCappedMetrics(capValue: number) {
      const cappedRois = uncappedExitRois.map(roi => Math.min(capValue, Math.max(-100, roi)));
      
      const wins = cappedRois.filter(r => r > 0);
      const losses = cappedRois.filter(r => r < 0);
      const avgWin = wins.length > 0 ? mean(wins) : 0;
      const avgLoss = losses.length > 0 ? mean(losses) : 0;
      const wrExit = wins.length / (cappedRois.length || 1);
      
      const expectancy = wrExit * avgWin + (1 - wrExit) * avgLoss;

      const grossProfit = wins.reduce((sum, r) => sum + r, 0);
      const grossLoss = Math.abs(losses.reduce((sum, r) => sum + r, 0));
      const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit;

      console.log(`  Capped at ${capValue}%:`);
      console.log(`    - Expectancy:    ${expectancy.toFixed(2)}% ROI`);
      console.log(`    - Profit Factor: ${profitFactor.toFixed(2)}`);
    }

    console.log(`\nMotor: ${label}`);
    console.log(`  - Triggers:        ${total}`);
    console.log(`  - Win Rate:        ${winRate.toFixed(2)}%`);
    console.log(`  - Mediana ROI:     ${medianRoi.toFixed(2)}%`);
    console.log(`  - Trimmed Mean 10%:${trimmed10Roi.toFixed(2)}%`);
    printCappedMetrics(1000);
    printCappedMetrics(500);
    printCappedMetrics(300);
  }

  evaluateCappedPerformance('Legacy HC', simLegacy);
  evaluateCappedPerformance('Shadow A (Optimizado Sombra V2)', simShadowA);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT: ABLATION STUDY
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 2: ABLATION STUDY (Impacto en Capacidad Predictiva)');
  console.log('======================================================================');

  function printAblationRow(label: string, triggers: any[]) {
    const total = triggers.length;
    const winRate = total > 0 ? (triggers.filter(tr => ((tr.postTriggerMaxMc - tr.marketcapAtTrigger) / tr.marketcapAtTrigger) * 100 >= 20).length / total) * 100 : 0;
    const cappedRois = triggers.map(tr => {
      const roi = ((tr.exitMc - tr.marketcapAtTrigger) / tr.marketcapAtTrigger) * 100;
      return Math.min(500, Math.max(-100, roi));
    });
    const expectancy = total > 0 ? mean(cappedRois) : 0;
    console.log(`  - ${label.padEnd(25)} | Triggers: ${total.toString().padStart(5)} | Win Rate: ${winRate.toFixed(2).padStart(6)}% | Expectancy (Capped 500%): ${expectancy.toFixed(2).padStart(8)}%`);
  }

  printAblationRow('Motor Completo (Shadow A)', simShadowA);
  printAblationRow('Quitar devTrust', simNoDev);
  printAblationRow('Quitar momentumQuality', simNoMom);
  printAblationRow('Quitar qualityScore', simNoQual);
  printAblationRow('Quitar sustainabilityScore', simNoSust);
  printAblationRow('Quitar clusterToxicity', simNoTox);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT: AUC (AREA UNDER THE ROC CURVE)
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 3: ÁREA BAJO LA CURVA ROC (AUC - Área Under Curve)');
  console.log('======================================================================');

  const legacyAUC = calculateAUC(legacyScores, targetLabels);
  const shadowAUC = calculateAUC(shadowAScores, targetLabels);

  console.log(`  - AUC para Legacy ` + `alphaScore` + `:  ${legacyAUC.toFixed(4)}`);
  console.log(`  - AUC para Shadow A ` + `alphaScore` + `: ${shadowAUC.toFixed(4)}`);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT: CALIBRATION OBSERVED VS EXPECTED
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 4: GRÁFICO DE CALIBRACIÓN (Observed vs Expected Win Rate)');
  console.log('======================================================================');

  // We segment Shadow A score into bins of 0.10 size and calculate observed WR for triggers
  const scoreBins = [
    { name: '0.0 - 0.20', filter: (s: number) => s < 0.20 },
    { name: '0.20 - 0.30', filter: (s: number) => s >= 0.20 && s < 0.30 },
    { name: '0.30 - 0.40', filter: (s: number) => s >= 0.30 && s < 0.40 },
    { name: '0.40 - 0.50', filter: (s: number) => s >= 0.40 && s < 0.50 },
    { name: '0.50 - 0.60', filter: (s: number) => s >= 0.50 && s < 0.60 },
    { name: '0.60 - 0.80', filter: (s: number) => s >= 0.60 && s < 0.80 },
    { name: '0.80 - 1.00', filter: (s: number) => s >= 0.80 }
  ];

  console.log('------------------------------------------------------------');
  console.log('  Rango de Score Shadow  | Samples | Observed Win Rate (>=20%)');
  console.log('------------------------------------------------------------');
  for (const b of scoreBins) {
    const binSnaps = simShadowA.filter(s => b.filter(s.score));
    const count = binSnaps.length;
    const wins = binSnaps.filter(s => ((s.postTriggerMaxMc - s.marketcapAtTrigger) / s.marketcapAtTrigger) * 100 >= 20).length;
    const wr = count > 0 ? (wins / count) * 100 : 0;
    console.log(`  ${b.name.padEnd(24)} | ${count.toString().padStart(7)} | ${wr.toFixed(2).padStart(23)}%`);
  }

  process.exit(0);
}

run().catch(console.error);
