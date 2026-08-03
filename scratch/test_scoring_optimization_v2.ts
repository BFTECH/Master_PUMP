import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import FeatureSnapshot from '../src/models/FeatureSnapshot';

function mean(arr: number[]): number {
  return arr.length === 0 ? 0 : arr.reduce((sum, val) => sum + val, 0) / arr.length;
}

async function run() {
  await connectDB();

  const snapshots = await FeatureSnapshot.find({
    roi24h: { $exists: true, $ne: null }
  }).lean();

  console.log(`Loaded ${snapshots.length} historical alerts for simulation.`);

  const hcSnaps = snapshots.filter(s => s.alertType === 'high_conviction');
  const eaSnaps = snapshots.filter(s => s.alertType === 'early_alpha');
  
  console.log('\n--- BASELINE PERFORMANCE ---');
  console.log(`High Conviction: n = ${hcSnaps.length} | Win Rate = ${(hcSnaps.filter(s => s.roi24h! >= 20).length / hcSnaps.length * 100).toFixed(2)}% | Avg ROI = ${mean(hcSnaps.map(s => s.roi24h!)).toFixed(2)}%`);

  const minDevTrusts = [0.15, 0.20, 0.25, 0.30];
  const sigmaMultipliers = [0.0, 0.2, 0.5, 1.0];

  let absoluteBestConfig: any = null;

  for (const minDevTrust of minDevTrusts) {
    for (const sigmaMul of sigmaMultipliers) {
      let bestConfigForRun: any = null;
      let maxWinRateForRun = 0;

      for (let w_mom = 0.05; w_mom <= 0.30; w_mom += 0.05) {
        for (let w_dev = 0.20; w_dev <= 0.60; w_dev += 0.05) {
          for (let w_qual = 0.10; w_qual <= 0.35; w_qual += 0.05) {
            const w_sust = 1.0 - (w_mom + w_dev + w_qual);
            if (w_sust < 0.05 || w_sust > 0.40) continue;

            for (let threshold = 0.35; threshold <= 0.60; threshold += 0.02) {
              const triggered = [];
              for (const s of snapshots) {
                const f = s.features;
                
                const SELL_PRESSURE_CENTER = 0.45;
                const SELL_PRESSURE_STEEPNESS = 10;
                const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(f.sellPressure - SELL_PRESSURE_CENTER) * SELL_PRESSURE_STEEPNESS));
                const pressureMultiplier = 1.0 - sellPressurePenalty;

                const rawAlpha = f.momentumScore * w_mom + f.qualityScore * w_qual + f.sustainabilityScore * w_sust + f.devTrustScore * w_dev;
                let score = rawAlpha * pressureMultiplier;

                // Penalty only (no positive boost from clusterTrustScore)
                const walletQualityDelta = f.clusterTrustScore ?? 0;
                const delta01 = walletQualityDelta / 100;
                if (delta01 < 0) {
                  score += delta01;
                }

                score = Math.max(0, Math.min(1.0, score));

                // Uncertainty penalty
                const sigma = 0.05; // default sigma for new tokens
                const simulatedLowerBound = score - sigmaMul * sigma;

                if (simulatedLowerBound >= threshold && f.momentumScore >= 0.20 && f.devTrustScore >= minDevTrust) {
                  triggered.push(s);
                }
              }

              if (triggered.length >= 10) { // Keep minimum count at 10 for low-count constraints
                const wins = triggered.filter(s => s.roi24h! >= 20).length;
                const wr = (wins / triggered.length) * 100;
                const avgRoi = mean(triggered.map(s => s.roi24h!));

                if (wr > maxWinRateForRun || (wr === maxWinRateForRun && avgRoi > (bestConfigForRun?.avgRoi || -100))) {
                  maxWinRateForRun = wr;
                  bestConfigForRun = {
                    w_mom,
                    w_dev,
                    w_qual,
                    w_sust,
                    threshold,
                    minDevTrust,
                    sigmaMul,
                    count: triggered.length,
                    winRate: wr,
                    avgRoi
                  };
                }
              }
            }
          }
        }
      }

      if (bestConfigForRun) {
        console.log(`\nConfig for minDevTrust=${minDevTrust}, sigmaMul=${sigmaMul}:`);
        console.log(`  Weights: mom=${bestConfigForRun.w_mom.toFixed(2)}, dev=${bestConfigForRun.w_dev.toFixed(2)}, qual=${bestConfigForRun.w_qual.toFixed(2)}, sust=${bestConfigForRun.w_sust.toFixed(2)}`);
        console.log(`  Threshold: ${bestConfigForRun.threshold.toFixed(2)}`);
        console.log(`  Metrics: count=${bestConfigForRun.count} | WinRate=${bestConfigForRun.winRate.toFixed(2)}% | AvgROI=${bestConfigForRun.avgRoi.toFixed(2)}%`);
        
        if (!absoluteBestConfig || bestConfigForRun.winRate > absoluteBestConfig.winRate || (bestConfigForRun.winRate === absoluteBestConfig.winRate && bestConfigForRun.avgRoi > absoluteBestConfig.avgRoi)) {
          absoluteBestConfig = bestConfigForRun;
        }
      }
    }
  }

  console.log('\n==================================================');
  console.log('🏆 ABSOLUTE BEST HIGH CONVICTION CONFIGURATION');
  console.log('==================================================');
  if (absoluteBestConfig) {
    console.log(`Weights:`);
    console.log(`  - Momentum (w_mom):       ${absoluteBestConfig.w_mom.toFixed(2)}`);
    console.log(`  - Developer Trust (w_dev): ${absoluteBestConfig.w_dev.toFixed(2)}`);
    console.log(`  - Quality (w_qual):        ${absoluteBestConfig.w_qual.toFixed(2)}`);
    console.log(`  - Sustainability (w_sust): ${absoluteBestConfig.w_sust.toFixed(2)}`);
    console.log(`Threshold (hcThreshold):    ${absoluteBestConfig.threshold.toFixed(2)}`);
    console.log(`Constraints:`);
    console.log(`  - minDevTrust:            ${absoluteBestConfig.minDevTrust.toFixed(2)}`);
    console.log(`  - sigmaMultiplier:        ${absoluteBestConfig.sigmaMul.toFixed(1)}`);
    console.log(`Metrics:`);
    console.log(`  - Signals Count:          ${absoluteBestConfig.count}`);
    console.log(`  - Win Rate (20%):         ${absoluteBestConfig.winRate.toFixed(2)}%`);
    console.log(`  - Average ROI:            ${absoluteBestConfig.avgRoi.toFixed(2)}%`);
  }

  process.exit(0);
}

run().catch(console.error);
