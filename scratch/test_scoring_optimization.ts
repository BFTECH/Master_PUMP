import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import FeatureSnapshot from '../src/models/FeatureSnapshot';

function mean(arr: number[]): number {
  return arr.length === 0 ? 0 : arr.reduce((sum, val) => sum + val, 0) / arr.length;
}

async function run() {
  await connectDB();

  // Load snapshots with resolved roi24h
  const snapshots = await FeatureSnapshot.find({
    roi24h: { $exists: true, $ne: null }
  }).lean();

  console.log(`Loaded ${snapshots.length} historical alerts for simulation.`);

  if (snapshots.length === 0) {
    console.log('No alerts for simulation.');
    process.exit(0);
  }

  // Current performance baseline
  const hcSnaps = snapshots.filter(s => s.alertType === 'high_conviction');
  const eaSnaps = snapshots.filter(s => s.alertType === 'early_alpha');
  
  console.log('\n--- BASELINE PERFORMANCE ---');
  console.log(`High Conviction: n = ${hcSnaps.length} | Win Rate = ${(hcSnaps.filter(s => s.roi24h! >= 20).length / hcSnaps.length * 100).toFixed(2)}% | Avg ROI = ${mean(hcSnaps.map(s => s.roi24h!)).toFixed(2)}%`);
  console.log(`Early Alpha:     n = ${eaSnaps.length} | Win Rate = ${(eaSnaps.filter(s => s.roi24h! >= 20).length / eaSnaps.length * 100).toFixed(2)}% | Avg ROI = ${mean(eaSnaps.map(s => s.roi24h!)).toFixed(2)}%`);

  // Grid search parameters
  let bestHcWinRate = 0;
  let bestHcRoi = -100;
  let bestHcConfig: any = null;
  let bestHcCount = 0;

  console.log('\nRunning Grid Search for High Conviction optimization...');

  // We want to optimize the scoring formula:
  // score = (momentum * w_mom + quality * w_qual + sustainability * w_sust + devTrust * w_dev) * pressureMultiplier + walletQualityDelta/100
  // Note: we can test removing the positive walletQualityDelta boost.
  
  for (let w_mom = 0.05; w_mom <= 0.25; w_mom += 0.05) {
    for (let w_dev = 0.20; w_dev <= 0.50; w_dev += 0.05) {
      for (let w_qual = 0.15; w_qual <= 0.35; w_qual += 0.05) {
        const w_sust = 1.0 - (w_mom + w_dev + w_qual);
        if (w_sust < 0.05 || w_sust > 0.35) continue;

        for (let threshold = 0.35; threshold <= 0.55; threshold += 0.02) {
          // Simulate for all snapshots
          const triggered = [];
          for (const s of snapshots) {
            const f = s.features;
            
            // Calculate sell pressure penalty
            const SELL_PRESSURE_CENTER = 0.45;
            const SELL_PRESSURE_STEEPNESS = 10;
            const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(f.sellPressure - SELL_PRESSURE_CENTER) * SELL_PRESSURE_STEEPNESS));
            const pressureMultiplier = 1.0 - sellPressurePenalty;

            // Raw alpha score
            const rawAlpha = f.momentumScore * w_mom + f.qualityScore * w_qual + f.sustainabilityScore * w_sust + f.devTrustScore * w_dev;
            let score = rawAlpha * pressureMultiplier;

            // Apply walletQualityDelta (clusterTrustScore in FeatureSnapshot)
            // Baseline V6/V7 behavior: adds walletQualityDelta directly
            // Optimization proposal: only keep penalty, remove positive boost
            const walletQualityDelta = f.clusterTrustScore ?? 0;
            const delta01 = walletQualityDelta / 100;
            if (delta01 < 0) {
              score += delta01; // Apply penalty
            }
            // If delta01 > 0, we don't add it (removing positive sniper boost)

            score = Math.max(0, Math.min(1.0, score));

            // Uncertainty penalty simulation: 1.96 * sigma
            // For HC, the baseline uses lowerBoundScore = score - 1.96 * sigma
            // Since we don't have historical sigma at alert time easily in features, let's assume average sigma is 0.05.
            // Let's test a reduced uncertainty penalty: 0.5 * sigma or 0.
            const sigma = 0.05;
            const simulatedLowerBound = score - 0.5 * sigma; // reduced penalty from 1.96 to 0.5

            if (simulatedLowerBound >= threshold && f.momentumScore >= 0.25 && f.devTrustScore >= 0.15) {
              triggered.push(s);
            }
          }

          if (triggered.length >= 15) { // Minimum sample size for statistical validity
            const wins = triggered.filter(s => s.roi24h! >= 20).length;
            const wr = (wins / triggered.length) * 100;
            const avgRoi = mean(triggered.map(s => s.roi24h!));

            // Prioritize Win Rate, then ROI
            if (wr > bestHcWinRate || (wr === bestHcWinRate && avgRoi > bestHcRoi)) {
              bestHcWinRate = wr;
              bestHcRoi = avgRoi;
              bestHcCount = triggered.length;
              bestHcConfig = {
                w_mom,
                w_dev,
                w_qual,
                w_sust,
                threshold,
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

  console.log('\n==================================================');
  console.log('🏆 BEST HIGH CONVICTION CONFIGURATION FOUND');
  console.log('==================================================');
  if (bestHcConfig) {
    console.log(`Weights:`);
    console.log(`  - Momentum:       ${bestHcConfig.w_mom.toFixed(2)} (was 0.45)`);
    console.log(`  - Developer Trust: ${bestHcConfig.w_dev.toFixed(2)} (was 0.00)`);
    console.log(`  - Quality:        ${bestHcConfig.w_qual.toFixed(2)} (was 0.30)`);
    console.log(`  - Sustainability: ${bestHcConfig.w_sust.toFixed(2)} (was 0.25)`);
    console.log(`Threshold:          ${bestHcConfig.threshold.toFixed(2)}`);
    console.log(`Metrics:`);
    console.log(`  - Signals Count:  ${bestHcConfig.count}`);
    console.log(`  - Win Rate (20%): ${bestHcConfig.winRate.toFixed(2)}% (Baseline: 4.26%)`);
    console.log(`  - Average ROI:    ${bestHcConfig.avgRoi.toFixed(2)}% (Baseline: -66.67%)`);
  } else {
    console.log('No configuration found that triggers at least 15 signals.');
  }

  process.exit(0);
}

run().catch(console.error);
