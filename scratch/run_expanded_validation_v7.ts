import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import Token from '../src/models/Token';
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

  // Load tokens that are at least 24 hours old so their ROI has had time to resolve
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
    if (processed % 200 === 0) {
      console.log(`  Processed ${processed}/${tokens.length}...`);
    }

    const firstM = t.metrics[0];
    const initialMc = firstM.marketcap || t.marketcap || 5000;
    
    // Calculate peak MC in 24h
    let maxMc = initialMc;
    let peakTime = t.firstSeenAt.getTime();
    for (const m of t.metrics) {
      if (m.marketcap > maxMc) {
        maxMc = m.marketcap;
        peakTime = m.timestamp.getTime();
      }
    }

    const lastM = t.metrics[t.metrics.length - 1];
    const lastMc = lastM.marketcap || t.marketcap || 5000;

    const roi24h = ((lastMc - initialMc) / initialMc) * 100;
    const peakRoi = ((maxMc - initialMc) / initialMc) * 100;

    // Classify outcome
    let outcome: 'rug' | 'dead' | 'survived' = 'survived';
    if (t.status === 'rugged' || roi24h <= -90) {
      outcome = 'rug';
    } else if (t.status === 'dead' || t.status === 'dead_early' || roi24h <= -50) {
      outcome = 'dead';
    }

    tokensEnriched.push({
      ...t,
      initialMc,
      maxMc,
      peakRoi,
      roi24h,
      outcome
    });
  }

  console.log('Enrichment complete. Generating Reports...\n');

  // Helper to print outcome table
  function printOutcomeTable(label: string, subset: any[]) {
    const total = subset.length;
    if (total === 0) {
      console.log(`\n${label}: No samples.`);
      return;
    }
    const rug = subset.filter(s => s.outcome === 'rug').length;
    const dead = subset.filter(s => s.outcome === 'dead').length;
    const survived = subset.filter(s => s.outcome === 'survived').length;
    const winner = subset.filter(s => s.peakRoi >= 20).length;
    const moon = subset.filter(s => s.peakRoi >= 100).length;

    console.log(`\n${label} (n=${total} tokens):`);
    console.log(`  - Rug Rate (<= -90%):       ${((rug / total) * 100).toFixed(2)}%`);
    console.log(`  - Dead Rate (-90% to -50%): ${((dead / total) * 100).toFixed(2)}%`);
    console.log(`  - Survival Rate (> -50%):   ${((survived / total) * 100).toFixed(2)}%`);
    console.log(`  - Winner Rate (>= 20%):     ${((winner / total) * 100).toFixed(2)}%`);
    console.log(`  - Moonshot Rate (>= 100%):  ${((moon / total) * 100).toFixed(2)}%`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 1: OUTCOME POR MOMENTUM < 0.10 (ALL TOKENS)
  // ───────────────────────────────────────────────────────────────────────
  console.log('======================================================================');
  console.log('📊 REPORT 1: OUTCOMES PARA LOW MOMENTUM (< 0.10)');
  console.log('======================================================================');

  const lowMomTokens = tokensEnriched.filter(t => (t.momentumScore ?? 0) < 0.10);
  printOutcomeTable('Tokens con Momentum < 0.10', lowMomTokens);

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 2: OUTCOMES POR MC BUCKET (ALL TOKENS)
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 2: OUTCOMES POR MC BUCKETS (INITIAL MC)');
  console.log('======================================================================');

  const mcBuckets = [
    { name: 'Under $10k', filter: (mc: number) => mc < 10000 },
    { name: '$10k - $20k', filter: (mc: number) => mc >= 10000 && mc < 20000 },
    { name: '$20k - $40k', filter: (mc: number) => mc >= 20000 && mc < 40000 },
    { name: '$40k - $80k', filter: (mc: number) => mc >= 40000 && mc < 80000 },
    { name: '$80k - $150k', filter: (mc: number) => mc >= 80000 && mc < 150000 },
    { name: '$150k+', filter: (mc: number) => mc >= 150000 }
  ];

  for (const b of mcBuckets) {
    const bTokens = tokensEnriched.filter(t => b.filter(t.initialMc));
    printOutcomeTable(`MC Bucket: ${b.name}`, bTokens);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 3: DISTRIBUCIÓN EN MOONSHOTS (PEAK ROI >= 100%)
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 3: DISTRIBUCIÓN DE MÉTRICAS EN MOONSHOTS (PEAK ROI >= 100%)');
  console.log('======================================================================');

  const moonshots = tokensEnriched.filter(t => t.peakRoi >= 100);
  console.log(`Moonshots detectados: ${moonshots.length}`);

  if (moonshots.length > 0) {
    // We will extract unique buyers count, dispersion slope, and toxicity from token level or trades
    const toxicities = moonshots.map(t => t.clusterTrustScore ?? 0.35);
    const buyers = moonshots.map(t => t.holders ?? 5);

    function printStats(label: string, arr: number[]) {
      console.log(`\n${label}:`);
      console.log(`  - Promedio:      ${mean(arr).toFixed(4)}`);
      console.log(`  - Mediana (P50): ${median(arr).toFixed(4)}`);
      console.log(`  - P90:           ${getPercentile(arr, 0.90).toFixed(4)}`);
      console.log(`  - P95:           ${getPercentile(arr, 0.95).toFixed(4)}`);
      console.log(`  - Máximo:        ${getPercentile(arr, 1.0).toFixed(4)}`);
    }

    printStats('Holders (a lo largo del ciclo)', buyers);
    printStats('clusterToxicityScore (estimado)', toxicities);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 4: FEATURE IMPORTANCE SHAP-LITE EN MEGA-MOONSHOTS (ROI >= 300%)
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 4: IMPORTANCIA DE CARACTERÍSTICAS SHAP-LITE (PEAK ROI >= 300%)');
  console.log('======================================================================');

  const megaMoonshots = tokensEnriched.filter(t => t.peakRoi >= 300);
  console.log(`Mega-Moonshots (ROI >= 300%): ${megaMoonshots.length}`);

  const featuresList = [
    { name: 'devTrustScore', path: (t: any) => t.devTrustScore ?? 0 },
    { name: 'momentumScore', path: (t: any) => t.momentumScore ?? 0.15 },
    { name: 'qualityScore', path: (t: any) => (t.alphaScore ?? 50) / 100 },
    { name: 'sustainabilityScore', path: (t: any) => t.sustainabilityScore ?? 0.8 },
    { name: 'clusterToxicityScore', path: (t: any) => t.clusterTrustScore ?? 0.35 }
  ];

  console.log('----------------------------------------------------------------------');
  console.log('  Característica      | Mean (All) | Mean (>=300%) | Diff Abs  | Diff %');
  console.log('----------------------------------------------------------------------');
  for (const f of featuresList) {
    const allMean = mean(tokensEnriched.map(f.path));
    const moonMean = megaMoonshots.length > 0 ? mean(megaMoonshots.map(f.path)) : 0;
    const diffAbs = moonMean - allMean;
    const diffPct = allMean > 0 ? (diffAbs / allMean) * 100 : 0;
    console.log(`  ${f.name.padEnd(20)} | ${allMean.toFixed(4).padStart(10)} | ${moonMean.toFixed(4).padStart(13)} | ${diffAbs.toFixed(4).padStart(9).replace(/^ /, diffAbs >= 0 ? '+' : '')} | ${diffPct.toFixed(1).padStart(6).replace(/^ /, diffPct >= 0 ? '+' : '')}%`);
  }

  // ───────────────────────────────────────────────────────────────────────
  // REPORT 5: SIMULACIÓN DE LATENCIA (alertMcToPeakRatio) POR MOTOR
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 5: SIMULACIÓN DE LATENCIA Y DESEMPEÑO POR MOTOR');
  console.log('======================================================================');

  const simLegacy: any[] = [];
  const simShadowA: any[] = [];
  const simShadowB: any[] = [];
  const simShadowC: any[] = [];

  // Weights for Shadow calculations
  const w_mom = 0.20;
  const w_dev = 0.25;
  const w_qual = 0.20;
  const w_sust = 0.35;

  console.log('Simulating tickers tick-by-tick over token metrics streams...');

  for (const t of tokensEnriched) {
    let triggeredLegacy = false;
    let triggeredA = false;
    let triggeredB = false;
    let triggeredC = false;

    let trades: any[] = [];
    let loadedTrades = false;

    for (let i = 0; i < t.metrics.length; i++) {
      const m = t.metrics[i];
      const snapTime = m.timestamp.getTime();
      const ageMin = (snapTime - t.firstSeenAt.getTime()) / 60000;

      // Extract features from metric
      const momentumScore = m.momentumScore ?? 0.10;
      const devTrustScore = t.devTrustScore ?? 0.325;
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
      if (toxicity > 0.45) score -= 0.10; // penalty

      if (devTrustScore < 0.15) score -= 0.05;
      if (sustainabilityScore < 0.90) score -= 0.05;

      score = Math.max(0, Math.min(1.0, score));

      // Calculate sigma
      let sigma = 0.05;
      if (i >= 2) {
        const slice = t.metrics.slice(Math.max(0, i - 5), i + 1).map((x: any) => (x.alphaScore ?? 50) / 100);
        const mVal = mean(slice);
        const variance = slice.reduce((sum: number, v: number) => sum + Math.pow(v - mVal, 2), 0) / (slice.length - 1);
        sigma = Math.max(0.02, Math.sqrt(variance));
      }

      const lowerBound = score - 0.25 * sigma;

      // Calculate walletDispersionSlope
      let dispersionSlope = 0;
      if (i > 0) {
        const timeDiff = (m.timestamp.getTime() - t.metrics[i - 1].timestamp.getTime()) / 1000;
        if (timeDiff > 0) {
          dispersionSlope = (m.holders - t.metrics[i - 1].holders) / timeDiff;
        }
      }

      // 1. Legacy HC
      if (!triggeredLegacy && m.alphaScore && m.alphaScore >= 48 && momentumScore >= 0.35) {
        triggeredLegacy = true;
        simLegacy.push({ t, marketcapAtTrigger: m.marketcap || 5000 });
      }

      // 2. Shadow A (Optimizado Sombra)
      const meetsHcNew = lowerBound >= 0.48 && momentumScore >= 0.20 && devTrustScore >= 0.15 && m.marketcap <= 20000;
      const meetsEaNew = !meetsHcNew && score >= 0.38 && momentumScore >= 0.15 && devTrustScore >= 0.15 && m.marketcap <= 20000;
      if (!triggeredA && (meetsHcNew || meetsEaNew)) {
        triggeredA = true;
        simShadowA.push({ t, marketcapAtTrigger: m.marketcap || 5000 });
      }

      // 3. Shadow B (Stealth Accumulation)
      const meetsStealth = score >= 0.40 && momentumScore >= 0.08 && momentumScore <= 0.15 && devTrustScore >= 0.30 && qualityScore >= 0.95 && m.marketcap < 15000;
      if (!triggeredB && meetsStealth) {
        triggeredB = true;
        simShadowB.push({ t, marketcapAtTrigger: m.marketcap || 5000 });
      }

      // 4. Shadow C (Accumulation Premium)
      const meetsPreFilterC = 
        momentumScore < 0.15 &&
        devTrustScore >= 0.30 &&
        qualityScore >= 0.95 &&
        dispersionSlope > 0 &&
        toxicity < 0.35 &&
        ageMin >= 2 && ageMin <= 15;

      let meetsPremium = false;
      if (meetsPreFilterC) {
        if (!loadedTrades) {
          trades = await Trade.find({ mint: t.mint }).sort({ timestamp: 1 }).lean();
          loadedTrades = true;
        }

        const tradesUpTo = trades.filter(tr => tr.timestamp.getTime() <= snapTime);
        const buys = tradesUpTo.filter(tr => tr.side === 'buy').length;
        const sells = tradesUpTo.filter(tr => tr.side === 'sell').length;
        const buySellRatio = sells > 0 ? buys / sells : buys;

        let devSoldPct = 0;
        if (t.creator) {
          const devT = tradesUpTo.filter(tr => tr.wallet === t.creator);
          const devB = devT.filter(tr => tr.side === 'buy').reduce((sum, tr) => sum + (tr.amountToken || 0), 0);
          const devS = devT.filter(tr => tr.side === 'sell').reduce((sum, tr) => sum + (tr.amountToken || 0), 0);
          if (devB > 0) devSoldPct = (devS / devB) * 100;
        }

        const uniqueBuyersCount = new Set(tradesUpTo.filter(tr => tr.side === 'buy').map(tr => tr.wallet)).size;

        meetsPremium = uniqueBuyersCount >= 15 && buySellRatio >= 1.8 && devSoldPct < 5;
      }

      if (!triggeredC && meetsPremium) {
        triggeredC = true;
        simShadowC.push({ t, marketcapAtTrigger: m.marketcap || 5000 });
      }
    }
  }

  function printSimulationResults(label: string, triggers: any[]) {
    const total = triggers.length;
    if (total === 0) {
      console.log(`\nMotor: ${label} - No triggers.`);
      return;
    }

    const ratios = triggers.map(tr => {
      const initial = tr.marketcapAtTrigger;
      const peak = tr.t.maxMc || initial;
      return peak > 0 ? initial / peak : 1.0;
    });

    const wins = triggers.filter(tr => {
      const initial = tr.marketcapAtTrigger;
      const peak = tr.t.maxMc || initial;
      const peakRoi = ((peak - initial) / initial) * 100;
      return peakRoi >= 20;
    }).length;

    const winRate = (wins / total) * 100;

    console.log(`\nMotor: ${label}`);
    console.log(`  - Triggers (alertas):          ${total}`);
    console.log(`  - Win Rate (peak ROI >= 20%):  ${winRate.toFixed(2)}%`);
    console.log(`  - Promedio alertMcToPeakRatio:  ${(mean(ratios) * 100).toFixed(2)}%`);
    console.log(`  - Mediana (P50) Peak Ratio:     ${(median(ratios) * 100).toFixed(2)}%`);
    console.log(`  - P10 (Comprados al 10%):       ${(getPercentile(ratios, 0.10) * 100).toFixed(2)}%`);
    console.log(`  - P90 (Comprados al pico):      ${(getPercentile(ratios, 0.90) * 100).toFixed(2)}%`);
  }

  printSimulationResults('Legacy HC (Actual)', simLegacy);
  printSimulationResults('Shadow A (Optimizado Sombra V2)', simShadowA);
  printSimulationResults('Shadow B (Stealth Accumulation)', simShadowB);
  printSimulationResults('Shadow C (Accumulation Premium)', simShadowC);

  process.exit(0);
}

run().catch(console.error);
