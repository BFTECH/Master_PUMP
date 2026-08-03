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

  // Pre-calculate variables
  console.log('Enriching snapshot records with detailed token metrics, trades, and timeline analysis...');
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

    // 1. Token age at alert (minutes)
    let tokenAgeMin = 0;
    if (tokenDoc && tokenDoc.firstSeenAt) {
      tokenAgeMin = (snapTime - tokenDoc.firstSeenAt.getTime()) / (60 * 1000);
    }

    // 2. Count trades and unique buyers up to snapshot time
    const tradesUpTo = await Trade.find({
      mint: s.mint,
      timestamp: { $lte: s.timestamp }
    }).lean();

    const uniqueBuyersSet = new Set(tradesUpTo.filter(t => t.side === 'buy').map(t => t.wallet));
    const uniqueBuyersCount = uniqueBuyersSet.size;

    const buysCount = tradesUpTo.filter(t => t.side === 'buy').length;
    const sellsCount = tradesUpTo.filter(t => t.side === 'sell').length;
    const buySellRatio = sellsCount > 0 ? buysCount / sellsCount : buysCount;

    // Dev trades
    let devSoldPercent = 0;
    if (tokenDoc && tokenDoc.creator) {
      const devTrades = tradesUpTo.filter(t => t.wallet === tokenDoc.creator);
      const devBuys = devTrades.filter(t => t.side === 'buy').reduce((sum, t) => sum + (t.amountToken || 0), 0);
      const devSells = devTrades.filter(t => t.side === 'sell').reduce((sum, t) => sum + (t.amountToken || 0), 0);
      if (devBuys > 0) {
        devSoldPercent = (devSells / devBuys) * 100;
      }
    }

    // 3. Cluster toxicity at snapshot time
    let clusterToxicityScore = 0.35;
    if (uniqueBuyersSet.size > 0) {
      try {
        const rep = await WalletQualityEngine.evaluateCluster(Array.from(uniqueBuyersSet));
        clusterToxicityScore = rep.clusterToxicityScore;
      } catch (err) {}
    }

    // 4. Estimación de sigma y walletDispersionSlope
    let walletDispersionSlope = 0;
    let sigma = 0.05;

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

      if (closestIdx > 0) {
        const latestM = tokenDoc.metrics[closestIdx];
        const prevM = tokenDoc.metrics[closestIdx - 1];
        const timeDiff = (latestM.timestamp.getTime() - prevM.timestamp.getTime()) / 1000;
        if (timeDiff > 0) {
          walletDispersionSlope = (latestM.holders - prevM.holders) / timeDiff;
        }
      }

      // Estimate sigma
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

    // 5. Find peak marketcap within 24 hours of alert
    let maxMc = initialMc;
    if (tokenDoc && tokenDoc.metrics) {
      const twentyFourHoursMs = 24 * 60 * 60 * 1000;
      for (const m of tokenDoc.metrics) {
        const ageSinceAlert = m.timestamp.getTime() - snapTime;
        if (ageSinceAlert >= 0 && ageSinceAlert <= twentyFourHoursMs) {
          if (m.marketcap > maxMc) {
            maxMc = m.marketcap;
          }
        }
      }
    }

    snapsWithDetails.push({
      ...s,
      tokenAgeMin,
      uniqueBuyersCount,
      buySellRatio,
      devSoldPercent,
      clusterToxicityScore,
      walletDispersionSlope,
      sigma,
      maxMc,
      marketcapAtAlert: initialMc
    });
  }

  console.log('Enrichment complete. Starting Report Generation...\n');

  // Outcome statistics helper
  function calculateOutcomeStats(subset: any[]) {
    const total = subset.length;
    if (total === 0) {
      return { total, rug: 0, dead: 0, survived: 0, winner: 0, moonshot: 0 };
    }
    const rug = subset.filter(s => s.roi24h! <= -90).length;
    const dead = subset.filter(s => s.roi24h! > -90 && s.roi24h! <= -50).length;
    const survived = subset.filter(s => s.roi24h! > -50).length;
    const winner = subset.filter(s => s.roi24h! >= 20).length;
    const moonshot = subset.filter(s => s.roi24h! >= 100).length;

    return {
      total,
      rugPct: (rug / total) * 100,
      deadPct: (dead / total) * 100,
      survivedPct: (survived / total) * 100,
      winnerPct: (winner / total) * 100,
      moonshotPct: (moonshot / total) * 100
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 1: OUTCOME POR MOMENTUM < 0.10
  // ───────────────────────────────────────────────────────────────────────
  console.log('======================================================================');
  console.log('📊 REPORT 1: OUTCOMES PARA LOW MOMENTUM (< 0.10)');
  console.log('======================================================================');
  
  const lowMomSnaps = snapsWithDetails.filter(s => s.features.momentumScore < 0.10);
  const lowMomStats = calculateOutcomeStats(lowMomSnaps);
  
  console.log(`Muestras con Momentum < 0.10 (n=${lowMomStats.total}):`);
  console.log(`  - Rug Rate (<= -90% ROI):  ${lowMomStats.rugPct?.toFixed(2)}%`);
  console.log(`  - Dead Rate (-90% to -50%):${lowMomStats.deadPct?.toFixed(2)}%`);
  console.log(`  - Survival Rate (> -50%):  ${lowMomStats.survivedPct?.toFixed(2)}%`);
  console.log(`  - Winner Rate (>= 20%):    ${lowMomStats.winnerPct?.toFixed(2)}%`);
  console.log(`  - Moonshot Rate (>= 100%): ${lowMomStats.moonshotPct?.toFixed(2)}%`);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 2: OUTCOMES POR MC BUCKET
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 2: OUTCOMES POR MC BUCKETS');
  console.log('======================================================================');

  const mcBuckets = [
    { name: 'Under $10k', filter: (mc: number) => mc < 10000 },
    { name: '$10k - $20k', filter: (mc: number) => mc >= 10000 && mc < 20000 },
    { name: '$20k - $40k', filter: (mc: number) => mc >= 20000 && mc < 40000 },
    { name: '$40k - $80k', filter: (mc: number) => mc >= 40000 && mc < 80000 },
    { name: '$80k - $150k', filter: (mc: number) => mc >= 80000 && mc < 150000 },
    { name: '$150k+', filter: (mc: number) => mc >= 150000 }
  ];

  console.log('-----------------------------------------------------------------------------');
  console.log('  MC Bucket    | Samples | Rug %   | Dead %  | Survived % | Winner % | Moonshot %');
  console.log('-----------------------------------------------------------------------------');
  for (const b of mcBuckets) {
    const bSnaps = snapsWithDetails.filter(s => b.filter(s.marketcapAtAlert));
    const stats = calculateOutcomeStats(bSnaps);
    if (stats.total > 0) {
      console.log(`  ${b.name.padEnd(12)} | ${stats.total.toString().padStart(7)} | ${stats.rugPct?.toFixed(1).padStart(6)}% | ${stats.deadPct?.toFixed(1).padStart(6)}% | ${stats.survivedPct?.toFixed(1).padStart(9)}% | ${stats.winnerPct?.toFixed(1).padStart(7)}% | ${stats.moonshotPct?.toFixed(1).padStart(9)}%`);
    } else {
      console.log(`  ${b.name.padEnd(12)} |       0 |    0.0% |    0.0% |      0.0% |    0.0% |      0.0%`);
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 3: DISTRIBUCIONES EN MOONSHOTS (ROI >= 100%)
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 3: DISTRIBUCIÓN DE MÉTRICAS EN MOONSHOTS (ROI >= 100%)');
  console.log('======================================================================');

  const moonshots = snapsWithDetails.filter(s => s.roi24h! >= 100);
  console.log(`Muestras: ${moonshots.length}`);

  if (moonshots.length > 0) {
    const buyers = moonshots.map(s => s.uniqueBuyersCount);
    const slopes = moonshots.map(s => s.walletDispersionSlope);
    const toxicities = moonshots.map(s => s.clusterToxicityScore);

    function printStats(label: string, arr: number[]) {
      console.log(`\n${label}:`);
      console.log(`  - Promedio:      ${mean(arr).toFixed(4)}`);
      console.log(`  - Mediana (P50): ${median(arr).toFixed(4)}`);
      console.log(`  - P90:           ${getPercentile(arr, 0.90).toFixed(4)}`);
      console.log(`  - P95:           ${getPercentile(arr, 0.95).toFixed(4)}`);
      console.log(`  - Máximo:        ${getPercentile(arr, 1.0).toFixed(4)}`);
    }

    printStats('uniqueBuyersCount', buyers);
    printStats('walletDispersionSlope', slopes);
    printStats('clusterToxicityScore', toxicities);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 4: FEATURE IMPORTANCE SHAP-LITE EN MOONSHOTS >= 300%
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 4: IMPORTANCIA DE CARACTERÍSTICAS SHAP-LITE (ROI >= 300%)');
  console.log('======================================================================');

  const megaMoonshots = snapsWithDetails.filter(s => s.roi24h! >= 300);
  console.log(`Muestras (ROI >= 300%): ${megaMoonshots.length}`);

  const featuresList = [
    { name: 'devTrustScore', path: (s: any) => s.features.devTrustScore ?? 0 },
    { name: 'momentumScore', path: (s: any) => s.features.momentumScore ?? 0 },
    { name: 'qualityScore', path: (s: any) => s.features.qualityScore ?? 0 },
    { name: 'sustainabilityScore', path: (s: any) => s.features.sustainabilityScore ?? 0 },
    { name: 'clusterToxicityScore', path: (s: any) => s.clusterToxicityScore ?? 0.35 }
  ];

  console.log('----------------------------------------------------------------------');
  console.log('  Característica      | Mean (All) | Mean (>=300%) | Diff Abs  | Diff %');
  console.log('----------------------------------------------------------------------');
  for (const f of featuresList) {
    const allMean = mean(snapsWithDetails.map(f.path));
    const moonMean = megaMoonshots.length > 0 ? mean(megaMoonshots.map(f.path)) : 0;
    const diffAbs = moonMean - allMean;
    const diffPct = allMean > 0 ? (diffAbs / allMean) * 100 : 0;
    console.log(`  ${f.name.padEnd(20)} | ${allMean.toFixed(4).padStart(10)} | ${moonMean.toFixed(4).padStart(13)} | ${diffAbs.toFixed(4).padStart(9).replace(/^ /, diffAbs >= 0 ? '+' : '')} | ${diffPct.toFixed(1).padStart(6).replace(/^ /, diffPct >= 0 ? '+' : '')}%`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 5: COMPARACIÓN DE alertMcToPeakRatio POR MOTOR
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 5: LATENCIA (alertMcToPeakRatio) POR TIPO DE MOTOR');
  console.log('======================================================================');

  // Parameters for engines
  const w_mom = 0.20;
  const w_dev = 0.25;
  const w_qual = 0.20;
  const w_sust = 0.35;

  const legacyHC = snapsWithDetails.filter(s => s.alertType === 'high_conviction');
  const legacyEA = snapsWithDetails.filter(s => s.alertType === 'early_alpha');

  const simShadowA: any[] = [];
  const simShadowB: any[] = [];
  const simShadowC: any[] = [];

  for (const s of snapsWithDetails) {
    const f = s.features;
    const tox = s.clusterToxicityScore;
    
    const momentumQuality = f.momentumScore * (1 - tox);

    // Raw score shadow_v2
    const SELL_PRESSURE_CENTER = 0.45;
    const SELL_PRESSURE_STEEPNESS = 10;
    const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(f.sellPressure - SELL_PRESSURE_CENTER) * SELL_PRESSURE_STEEPNESS));
    const pressureMultiplier = 1.0 - sellPressurePenalty;

    const rawAlpha = momentumQuality * w_mom + f.qualityScore * w_qual + f.sustainabilityScore * w_sust + f.devTrustScore * w_dev;
    let score = rawAlpha * pressureMultiplier;

    // Cluster trust penalty
    const walletQualityDelta = f.clusterTrustScore ?? 0;
    if (walletQualityDelta < 0) {
      score += walletQualityDelta / 100;
    }

    // Soft penalties
    if (f.devTrustScore < 0.15) score -= 0.05;
    if (f.sustainabilityScore < 0.90) score -= 0.05;

    score = Math.max(0, Math.min(1.0, score));
    const lowerBound = score - 0.25 * s.sigma;

    // Shadow A (Optimizado Shadow V2): Momentum >= 0.20, devTrust >= 0.15, maxMarketcap <= 20000
    const meetsShadowA_HC = lowerBound >= 0.48 && f.momentumScore >= 0.20 && f.devTrustScore >= 0.15 && s.marketcapAtAlert <= 20000 && f.sellPressure <= 0.40;
    const meetsShadowA_EA = !meetsShadowA_HC && score >= 0.38 && f.momentumScore >= 0.15 && f.devTrustScore >= 0.15 && s.marketcapAtAlert <= 20000 && f.sellPressure <= 0.45;
    
    if (meetsShadowA_HC || meetsShadowA_EA) {
      simShadowA.push(s);
    }

    // Shadow B (Stealth Accumulation): Momentum >= 0.08, Momentum <= 0.15, devTrust >= 0.30, qualityScore >= 0.95, maxMarketcap < 15000
    const meetsShadowB = score >= 0.40 && f.momentumScore >= 0.08 && f.momentumScore <= 0.15 && f.devTrustScore >= 0.30 && f.qualityScore >= 0.95 && s.marketcapAtAlert < 15000 && f.sellPressure <= 0.40;
    if (meetsShadowB) {
      simShadowB.push(s);
    }

    // Shadow C (Accumulation Premium): Momentum < 0.15, devTrust >= 0.30, qualityScore >= 0.95, dispersionSlope > 0, toxicity < 0.35, uniqueBuyers >= 15, buySellRatio >= 1.8, devSoldPercent < 5%
    const meetsShadowC = 
      f.momentumScore < 0.15 &&
      f.devTrustScore >= 0.30 &&
      f.qualityScore >= 0.95 &&
      s.walletDispersionSlope > 0 &&
      s.clusterToxicityScore < 0.35 &&
      s.uniqueBuyersCount >= 15 &&
      s.buySellRatio >= 1.8 &&
      s.devSoldPercent < 5 &&
      s.tokenAgeMin >= 2 && s.tokenAgeMin <= 15;
    
    if (meetsShadowC) {
      simShadowC.push(s);
    }
  }

  function printPeakRatioStats(label: string, subset: any[]) {
    const ratios = subset.map(s => {
      const initial = s.marketcapAtAlert || 5000;
      const peak = s.maxMc || initial;
      return peak > 0 ? initial / peak : 1.0;
    });

    console.log(`\nMotor: ${label} (n=${subset.length} alertas)`);
    console.log(`  - Promedio alertMcToPeakRatio:  ${(mean(ratios) * 100).toFixed(2)}%`);
    console.log(`  - Mediana (P50) Peak Ratio:     ${(median(ratios) * 100).toFixed(2)}%`);
    console.log(`  - P10 (Comprados al 10%):       ${(getPercentile(ratios, 0.10) * 100).toFixed(2)}%`);
    console.log(`  - P90 (Comprados al pico):      ${(getPercentile(ratios, 0.90) * 100).toFixed(2)}%`);
  }

  printPeakRatioStats('Legacy HC (Actual)', legacyHC);
  printPeakRatioStats('Legacy EA (Actual)', legacyEA);
  printPeakRatioStats('Shadow A (Optimizado Sombra)', simShadowA);
  printPeakRatioStats('Shadow B (Stealth Accumulation)', simShadowB);
  printPeakRatioStats('Shadow C (Accumulation Premium)', simShadowC);

  process.exit(0);
}

run().catch(console.error);
