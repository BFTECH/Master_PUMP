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
  
  console.log('\n--- BASELINE ---');
  console.log(`High Conviction: n = ${hcSnaps.length} | Win Rate = ${(hcSnaps.filter(s => s.roi24h! >= 20).length / hcSnaps.length * 100).toFixed(2)}%`);

  // Testing gates
  const qualityGates = [0.0, 0.85, 0.90, 0.95];
  const sustainabilityGates = [0.0, 0.85, 0.90, 0.95];
  const devTrustGates = [0.15, 0.30, 0.45];

  let absoluteBest: any = null;

  for (const qGate of qualityGates) {
    for (const sGate of sustainabilityGates) {
      for (const dGate of devTrustGates) {
        
        // Grid search over weights
        for (let w_mom = 0.05; w_mom <= 0.20; w_mom += 0.05) {
          for (let w_dev = 0.25; w_dev <= 0.45; w_dev += 0.05) {
            for (let w_qual = 0.15; w_qual <= 0.30; w_qual += 0.05) {
              const w_sust = 1.0 - (w_mom + w_dev + w_qual);
              if (w_sust < 0.10 || w_sust > 0.35) continue;

              for (let threshold = 0.40; threshold <= 0.65; threshold += 0.05) {
                const triggered = [];
                for (const s of snapshots) {
                  const f = s.features;
                  
                  // Churn and sell pressure filters
                  if (f.qualityScore < qGate) continue;
                  if (f.sustainabilityScore < sGate) continue;
                  if (f.devTrustScore < dGate) continue;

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

                  // Reduced uncertainty penalty (0.5 * sigma)
                  const sigma = 0.05;
                  const simulatedLowerBound = score - 0.5 * sigma;

                  if (simulatedLowerBound >= threshold && f.momentumScore >= 0.20) {
                    triggered.push(s);
                  }
                }

                if (triggered.length >= 15) { // Ensure statistical significance
                  const wins = triggered.filter(s => s.roi24h! >= 20).length;
                  const wr = (wins / triggered.length) * 100;
                  const avgRoi = mean(triggered.map(s => s.roi24h!));

                  if (wr > (absoluteBest?.winRate || 0) || (wr === absoluteBest?.winRate && avgRoi > absoluteBest.avgRoi)) {
                    absoluteBest = {
                      w_mom,
                      w_dev,
                      w_qual,
                      w_sust,
                      threshold,
                      qGate,
                      sGate,
                      dGate,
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

      }
    }
  }

  console.log('\n==================================================');
  console.log('🏆 ABSOLUTE OPTIMAL HIGH CONVICTION CONFIGURATION');
  console.log('==================================================');
  if (absoluteBest) {
    console.log(`Weights:`);
    console.log(`  - Momentum (w_mom):       ${absoluteBest.w_mom.toFixed(2)}`);
    console.log(`  - Developer Trust (w_dev): ${absoluteBest.w_dev.toFixed(2)}`);
    console.log(`  - Quality (w_qual):        ${absoluteBest.w_qual.toFixed(2)}`);
    console.log(`  - Sustainability (w_sust): ${absoluteBest.w_sust.toFixed(2)}`);
    console.log(`Threshold (hcThreshold):    ${absoluteBest.threshold.toFixed(2)}`);
    console.log(`Hard Gates:`);
    console.log(`  - Min qualityScore:       ${absoluteBest.qGate.toFixed(2)}`);
    console.log(`  - Min sustainabilityScore: ${absoluteBest.sGate.toFixed(2)}`);
    console.log(`  - Min devTrustScore:      ${absoluteBest.dGate.toFixed(2)}`);
    console.log(`Metrics:`);
    console.log(`  - Signals Count:          ${absoluteBest.count}`);
    console.log(`  - Win Rate (20%):         ${absoluteBest.winRate.toFixed(2)}%`);
    console.log(`  - Average ROI:            ${absoluteBest.avgRoi.toFixed(2)}%`);
  } else {
    console.log('No configuration met the requirements.');
  }

  process.exit(0);
}

run().catch(console.error);
