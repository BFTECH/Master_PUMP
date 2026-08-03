import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';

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
    if (processed % 1000 === 0) {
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
  // REPORT 5: SIMULACIÓN DE LATENCIA Y DESEMPEÑO POR MOTOR
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n======================================================================');
  console.log('📊 REPORT 5: DETALLE COMPLETO DE CONFUSIÓN Y MFE POR MOTOR');
  console.log('======================================================================');

  const simLegacy: any[] = [];
  const simShadowA: any[] = [];
  const simShadowB: any[] = [];
  const simShadowC: any[] = [];

  // Weights for Shadow calculations (Baseline devTrust default success remains 0.20 as requested)
  const w_mom = 0.20;
  const w_dev = 0.25;
  const w_qual = 0.20;
  const w_sust = 0.35;

  console.log('Simulating tickers tick-by-tick...');

  for (const t of tokensEnriched) {
    let triggeredLegacy = false;
    let triggeredA = false;
    let triggeredB = false;
    let triggeredC = false;

    let trades: any[] = [];
    let loadedTrades = false;

    // Determine token peak MC achieved AFTER the trigger time
    const metricsCount = t.metrics.length;

    for (let i = 0; i < metricsCount; i++) {
      const m = t.metrics[i];
      const snapTime = m.timestamp.getTime();
      const ageMin = (snapTime - t.firstSeenAt.getTime()) / 60000;

      // Extract features from metric
      const momentumScore = m.momentumScore ?? 0.10;
      const devTrustScore = t.devTrustScore ?? 0.40; // Maintain historical 0.40 baseline (unmodified devTrust success 0.20)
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

      // Check filters
      // 1. Legacy HC
      if (!triggeredLegacy && m.alphaScore && m.alphaScore >= 48 && momentumScore >= 0.35) {
        triggeredLegacy = true;
        // Find max MC and exit MC after trigger
        let postTriggerMaxMc = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postTriggerMaxMc) {
            postTriggerMaxMc = t.metrics[j].marketcap;
          }
        }
        const exitMc = t.metrics[metricsCount - 1].marketcap || 5000;
        simLegacy.push({
          t,
          marketcapAtTrigger: m.marketcap || 5000,
          postTriggerMaxMc,
          exitMc,
          triggerTime: snapTime
        });
      }

      // 2. Shadow A (Optimizado Sombra V2)
      const meetsHcNew = lowerBound >= 0.48 && momentumScore >= 0.20 && devTrustScore >= 0.15 && m.marketcap <= 20000;
      const meetsEaNew = !meetsHcNew && score >= 0.38 && momentumScore >= 0.15 && devTrustScore >= 0.15 && m.marketcap <= 20000;
      if (!triggeredA && (meetsHcNew || meetsEaNew)) {
        triggeredA = true;
        let postTriggerMaxMc = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postTriggerMaxMc) {
            postTriggerMaxMc = t.metrics[j].marketcap;
          }
        }
        const exitMc = t.metrics[metricsCount - 1].marketcap || 5000;
        simShadowA.push({
          t,
          marketcapAtTrigger: m.marketcap || 5000,
          postTriggerMaxMc,
          exitMc,
          triggerTime: snapTime
        });
      }

      // 3. Shadow B (Stealth Accumulation)
      const meetsStealth = score >= 0.35 && momentumScore >= 0.05 && momentumScore <= 0.20 && devTrustScore >= 0.15 && qualityScore >= 0.50 && m.marketcap < 15000;
      if (!triggeredB && meetsStealth) {
        triggeredB = true;
        let postTriggerMaxMc = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postTriggerMaxMc) {
            postTriggerMaxMc = t.metrics[j].marketcap;
          }
        }
        const exitMc = t.metrics[metricsCount - 1].marketcap || 5000;
        simShadowB.push({
          t,
          marketcapAtTrigger: m.marketcap || 5000,
          postTriggerMaxMc,
          exitMc,
          triggerTime: snapTime
        });
      }

      // 4. Shadow C (Accumulation Premium)
      const meetsPreFilterC = 
        momentumScore < 0.20 &&
        devTrustScore >= 0.15 &&
        qualityScore >= 0.50 &&
        dispersionSlope >= 0 &&
        toxicity < 0.45 &&
        ageMin >= 2 && ageMin <= 30;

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

        meetsPremium = uniqueBuyersCount >= 5 && buySellRatio >= 1.5 && devSoldPct < 10;
      }

      if (!triggeredC && meetsPremium) {
        triggeredC = true;
        let postTriggerMaxMc = m.marketcap || 5000;
        for (let j = i; j < metricsCount; j++) {
          if (t.metrics[j].marketcap > postTriggerMaxMc) {
            postTriggerMaxMc = t.metrics[j].marketcap;
          }
        }
        const exitMc = t.metrics[metricsCount - 1].marketcap || 5000;
        simShadowC.push({
          t,
          marketcapAtTrigger: m.marketcap || 5000,
          postTriggerMaxMc,
          exitMc,
          triggerTime: snapTime
        });
      }
    }
  }

  function analyzeEnginePerformance(label: string, triggers: any[]) {
    const totalTriggers = triggers.length;
    
    // Confusion Matrix over the 15,000 mature token dataset
    // Winners are defined as tokens achieving peak ROI >= 20% relative to initial MC
    const totalDatasetCount = tokensEnriched.length;
    const winnerMintsInDataset = new Set(tokensEnriched.filter(t => t.peakRoi >= 20).map(t => t.mint));
    
    const triggeredMints = new Set(triggers.map(tr => tr.t.mint));
    
    // True Positives (TP): triggered and reached peak ROI >= 20% after trigger
    let tp = 0;
    let fp = 0;
    
    const winnerExitRois: number[] = [];
    const loserExitRois: number[] = [];
    const peakRois: number[] = [];
    
    const allMcToPeakRatios: number[] = [];
    const winnerMcToPeakRatios: number[] = [];
    const winnerTimeToPeakMin: number[] = [];
    const winnerTimeTo20Min: number[] = [];

    for (const tr of triggers) {
      const initial = tr.marketcapAtTrigger;
      const peak = tr.postTriggerMaxMc;
      const exit = tr.exitMc;
      
      const peakRoi = ((peak - initial) / initial) * 100;
      const exitRoi = ((exit - initial) / initial) * 100;
      const mcToPeakRatio = peak > 0 ? initial / peak : 1.0;
      
      peakRois.push(peakRoi);
      allMcToPeakRatios.push(mcToPeakRatio);

      if (peakRoi >= 20) {
        tp++;
        winnerExitRois.push(exitRoi);
        winnerMcToPeakRatios.push(mcToPeakRatio);
        
        // Calculate latency timeToPeak & timeTo20%
        let peakTime = tr.triggerTime;
        let timeTo20 = -1;
        for (const m of tr.t.metrics) {
          const mTime = m.timestamp.getTime();
          if (mTime >= tr.triggerTime) {
            if (m.marketcap >= peak * 0.99 && peakTime === tr.triggerTime) {
              peakTime = mTime;
            }
            if (m.marketcap >= initial * 1.20 && timeTo20 === -1) {
              timeTo20 = (mTime - tr.triggerTime) / 60000;
            }
          }
        }
        winnerTimeToPeakMin.push((peakTime - tr.triggerTime) / 60000);
        if (timeTo20 !== -1) {
          winnerTimeTo20Min.push(timeTo20);
        }
      } else {
        fp++;
        loserExitRois.push(exitRoi);
      }
    }

    // False Negatives (FN): Not triggered, but peakRoi >= 20%
    let fn = 0;
    let tn = 0;
    for (const t of tokensEnriched) {
      if (!triggeredMints.has(t.mint)) {
        if (t.peakRoi >= 20) {
          fn++;
        } else {
          tn++;
        }
      }
    }

    const winRate = totalTriggers > 0 ? (tp / totalTriggers) * 100 : 0;
    
    const allExitRois = winnerExitRois.concat(loserExitRois);
    const wins = allExitRois.filter(r => r > 0);
    const losses = allExitRois.filter(r => r < 0);

    const avgWin = wins.length > 0 ? mean(wins) : 0;
    const avgLoss = losses.length > 0 ? mean(losses) : 0;
    const wrExit = wins.length / (allExitRois.length || 1);

    // Expectancy based on unbiased win/loss
    const expectancy = wrExit * avgWin + (1 - wrExit) * avgLoss;

    // Gross Profit vs Gross Loss exit ROIs based on unbiased win/loss
    const grossProfit = wins.reduce((sum, r) => sum + r, 0);
    const grossLoss = Math.abs(losses.reduce((sum, r) => sum + r, 0));
    const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit;

    console.log(`\n------------------------------------------------------------`);
    console.log(`📊 MOTOR: ${label}`);
    console.log(`------------------------------------------------------------`);
    console.log(`Matriz de Confusión:`);
    console.log(`  - True Positives (TP):   ${tp}`);
    console.log(`  - False Positives (FP):  ${fp}`);
    console.log(`  - False Negatives (FN):  ${fn}`);
    console.log(`  - True Negatives (TN):   ${tn}`);
    console.log(`Desempeño Comercial:`);
    console.log(`  - Triggers Emitidos:     ${totalTriggers}`);
    console.log(`  - Win Rate (peak >=20%): ${winRate.toFixed(2)}%`);
    console.log(`  - Exit ROI Promedio Win: ${avgWin.toFixed(2)}%`);
    console.log(`  - Exit ROI Promedio Loss:${avgLoss.toFixed(2)}%`);
    console.log(`  - EXPECTANCY:            ${expectancy.toFixed(2)}% (ROI esperado por trade)`);
    console.log(`  - PROFIT FACTOR:         ${profitFactor.toFixed(2)}`);
    console.log(`  - Max Favorable Excursion (MFE Average): ${mean(peakRois).toFixed(2)}% peak ROI`);
    console.log(`Análisis de Latencia (Peak Ratio & Speed):`);
    console.log(`  - alertMcToPeakRatio GLOBAL (Promedio):   ${(mean(allMcToPeakRatios) * 100).toFixed(2)}%`);
    console.log(`  - alertMcToPeakRatio GLOBAL (Mediana):    ${(median(allMcToPeakRatios) * 100).toFixed(2)}%`);
    console.log(`  - alertMcToPeakRatio WINNERS (Promedio):  ${(mean(winnerMcToPeakRatios) * 100).toFixed(2)}%`);
    console.log(`  - alertMcToPeakRatio WINNERS (Mediana P50): ${(median(winnerMcToPeakRatios) * 100).toFixed(2)}%  <-- [¡EL DATO CLAVE!]`);
    console.log(`  - Tiempo Promedio al Pico (Winners):      ${mean(winnerTimeToPeakMin).toFixed(2)} min`);
    console.log(`  - Tiempo Promedio hasta +20% (Winners):   ${mean(winnerTimeTo20Min).toFixed(2)} min`);
  }

  analyzeEnginePerformance('Legacy HC (Actual)', simLegacy);
  analyzeEnginePerformance('Shadow A (Optimizado Sombra V2)', simShadowA);
  analyzeEnginePerformance('Shadow B (Stealth Accumulation - Calibrated)', simShadowB);
  analyzeEnginePerformance('Shadow C (Accumulation Premium - Calibrated)', simShadowC);

  process.exit(0);
}

run().catch(console.error);
