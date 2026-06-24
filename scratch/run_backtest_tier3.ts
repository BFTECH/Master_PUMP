import { connectDB } from '../src/utils/db';
import Alert from '../src/models/Alert';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';
import { MicrostructureAnalyzer } from '../src/engines/alpha/MicrostructureAnalyzer';
import { MarketRegimeManager } from '../src/engines/alpha/MarketRegimeManager';
import { logger } from '../src/shared/logger';
import * as fs from 'fs';
import * as path from 'path';

// Sigmoid function helper
const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));

// Reconstruct Net Holder Growth from trades list
function calculateNetHolderGrowth(histTrades: any[], alertTime: Date, windowMs: number): number {
  const windowStart = alertTime.getTime() - windowMs;
  const startBalances: Record<string, { purchased: number; current: number }> = {};
  const endBalances: Record<string, { purchased: number; current: number }> = {};

  for (const t of histTrades) {
    const wallet = t.wallet;
    const isBeforeStart = t.timestamp.getTime() < windowStart;

    if (t.side === 'buy') {
      if (isBeforeStart) {
        if (!startBalances[wallet]) startBalances[wallet] = { purchased: 0, current: 0 };
        startBalances[wallet].purchased += t.amountToken;
        startBalances[wallet].current += t.amountToken;
      }
      if (!endBalances[wallet]) endBalances[wallet] = { purchased: 0, current: 0 };
      endBalances[wallet].purchased += t.amountToken;
      endBalances[wallet].current += t.amountToken;
    } else if (t.side === 'sell') {
      if (isBeforeStart) {
        if (startBalances[wallet]) startBalances[wallet].current -= t.amountToken;
      }
      if (endBalances[wallet]) endBalances[wallet].current -= t.amountToken;
    }
  }

  let newHolders = 0;
  let exitedHolders = 0;

  const holdersAtStart = new Set<string>();
  for (const wallet of Object.keys(startBalances)) {
    const b = startBalances[wallet];
    const minThreshold = Math.max(b.purchased * 0.25, 10000);
    if (b.current >= minThreshold) {
      holdersAtStart.add(wallet);
    }
  }

  for (const wallet of Object.keys(endBalances)) {
    const b = endBalances[wallet];
    const minThreshold = Math.max(b.purchased * 0.25, 10000);
    const isHolderAtEnd = b.current >= minThreshold;

    const wasHolderAtStart = holdersAtStart.has(wallet);

    if (isHolderAtEnd && !wasHolderAtStart) {
      newHolders++;
    } else if (!isHolderAtEnd && wasHolderAtStart) {
      exitedHolders++;
    }
  }

  return newHolders - exitedHolders;
}

async function main() {
  console.log('=== STARTING TIER 3 MASSIVE BACKTESTING ===\n');

  // 1. Connect to database
  await connectDB();
  console.log('✅ Connected to MongoDB.');

  // 2. Fetch historical alerts with 24h ROI tracked
  console.log('   - Querying historical alerts from MongoDB...');
  const alerts = await Alert.find({
    'roiSnapshots.roi24h': { $exists: true }
  })
    .sort({ createdAt: 1 }) // Chronological order for walk-forward validation
    .limit(1000)
    .lean();

  if (alerts.length === 0) {
    console.log('❌ No alerts found with tracked 24h ROI in MongoDB. Cannot run backtest.');
    process.exit(1);
  }

  console.log(`✅ Loaded ${alerts.length} historical alerts to analyze return structures.`);

  const dataset: any[] = [];
  let processedCount = 0;

  for (const alert of alerts) {
    const mint = alert.tokenMint;
    processedCount++;
    if (processedCount % 50 === 0) {
      console.log(`   - Reconstructed ${processedCount}/${alerts.length} alerts...`);
    }

    try {
      // Find corresponding token
      const token = await Token.findOne({ mint }).lean();
      if (!token) continue;

      // 1. Load historical trades created BEFORE or AT the alert timestamp
      const histTrades = await Trade.find({
        mint,
        timestamp: { $lte: alert.createdAt }
      }).sort({ timestamp: 1 }).lean();

      if (histTrades.length === 0) continue;

      // Extract unique buyer wallets and amounts Sol at that time
      const uniqueBuyers = [...new Set(histTrades.filter(t => t.side === 'buy').map(t => t.wallet))];
      const buyAmounts = histTrades.filter(t => t.side === 'buy').map(t => t.amountSol);

      // 2. Reconstruct crossTokenOverlap at the historical alert timestamp (from DB)
      const lookback2h = new Date(alert.createdAt.getTime() - 2 * 60 * 60 * 1000);
      const failedTokens = await Token.find({
        mint: { $ne: mint },
        createdAt: { $gte: lookback2h, $lt: alert.createdAt },
        status: { $in: ['rugged', 'dead_early'] }
      }).select('mint').lean();

      let crossTokenOverlap = 0;
      if (failedTokens.length > 0) {
        const failedMints = failedTokens.map(t => t.mint);
        const failedTrades = await Trade.find({
          mint: { $in: failedMints },
          side: 'buy',
          timestamp: { $lt: alert.createdAt }
        }).select('wallet').lean();
        const failedWalletsSet = new Set(failedTrades.map(t => t.wallet));
        
        let overlapCount = 0;
        for (const w of uniqueBuyers) {
          if (failedWalletsSet.has(w)) overlapCount++;
        }
        crossTokenOverlap = uniqueBuyers.length > 0 ? overlapCount / uniqueBuyers.length : 0;
      }

      // 3. Compute Wallet Age from DB-only (NO RPC calls — avoids 429 rate limiting)
      // For backtesting, estimate wallet age from earliest known trade in Trade collection.
      const walletAgeScores: number[] = [];
      const walletActivityScores: number[] = [];
      
      // Batch: find earliest trade for each buyer wallet
      for (const wallet of uniqueBuyers.slice(0, 20)) { // Cap at 20 wallets to avoid slow queries
        const earliest = await Trade.findOne({ wallet }).sort({ timestamp: 1 }).select('timestamp').lean();
        if (earliest && earliest.timestamp) {
          const ageDays = (alert.createdAt.getTime() - new Date(earliest.timestamp).getTime()) / (1000 * 60 * 60 * 24);
          walletAgeScores.push(Math.min(1.0, ageDays / 30));
        } else {
          walletAgeScores.push(0.5); // Unknown → neutral
        }
        
        const tradeCount = await Trade.countDocuments({ wallet, timestamp: { $lte: alert.createdAt } });
        walletActivityScores.push(Math.min(1.0, tradeCount / 50));
      }
      
      const medianFn = (arr: number[]) => {
        if (arr.length === 0) return 0.5;
        const sorted = [...arr].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      };
      
      const microResult = {
        ageScore: medianFn(walletAgeScores),
        activityScore: medianFn(walletActivityScores)
      };
      
      const tradeSizeEntropyVal = await MicrostructureAnalyzer.calculateTradeSizeEntropy(buyAmounts);

      // 4. Compute Dynamic Spam Index and lambda_t
      const totalRecentCreated = await Token.countDocuments({
        createdAt: { $gte: lookback2h, $lt: alert.createdAt }
      });
      const spamIndex = totalRecentCreated > 0
        ? Math.min(0.8, failedTokens.length / totalRecentCreated)
        : 0.2;
      const lambda_t = 0.12 * (1.0 - spamIndex);

      // 5. Calculate Sigmoid centered Microstructure Delta Overlay
      const z_age = microResult.ageScore - 0.5;
      const z_entropy = tradeSizeEntropyVal - 0.5;
      const z_activity = microResult.activityScore - 0.2;
      const netMicro = 3.0 * z_age + 2.0 * z_entropy - 2.5 * z_activity;
      const delta = (sigmoid(netMicro) - 0.5) * 2.0 * lambda_t;

      // 6. Calculate original score V4 vs new score V5 (with dynamic overlap penalty)
      const alphaScoreV4 = alert.scoreSnapshot.alphaScore / 100;
      const riskScore = alert.scoreSnapshot.riskScore / 100;
      const finalScoreV4 = alphaScoreV4 * (1.0 - riskScore * 0.5);

      // Add Delta Overlay
      let finalScoreV5 = finalScoreV4 + delta;
      
      // Apply Exponential Overlap Penalty
      // MarketRegimeManager is a global market-level classifier, not per-token.
      // In offline backtesting without Redis, getActiveParameters() falls back to CHOP.
      const regimeParams = await MarketRegimeManager.getActiveParameters();
      const regime = regimeParams.regime;
      const k_regime = (regime === 'CHOP' || regime === 'MANIPULATION_CHOP' || regime === 'MANIPULATION') ? 3.5 : 1.5;
      finalScoreV5 = finalScoreV5 * Math.exp(-k_regime * crossTokenOverlap);
      finalScoreV5 = Math.max(0, Math.min(1.0, finalScoreV5));

      // 7. Estimate Score Standard Deviation and Confidence Interval Lower Bound
      let sigma = 0.05; // Default for new
      if (token.metrics && token.metrics.length >= 3) {
        const thirtyMinAgo = alert.createdAt.getTime() - 30 * 60 * 1000;
        const recentScores = token.metrics
          .filter((m: any) => m.timestamp && new Date(m.timestamp).getTime() >= thirtyMinAgo && new Date(m.timestamp).getTime() <= alert.createdAt.getTime())
          .map((m: any) => (m.alphaScore || 0) / 100);

        if (recentScores.length >= 2) {
          const mean = recentScores.reduce((sum, v) => sum + v, 0) / recentScores.length;
          const variance = recentScores.reduce((sum, v) => sum + Math.pow(v - mean, 2), 0) / (recentScores.length - 1);
          sigma = Math.max(0.02, Math.sqrt(variance));
        }
      }
      const lowerBoundScore = Math.max(0, finalScoreV5 - 1.96 * sigma);

      // Reconstruct whether Early Alpha filters (instantReversal + dispersion) are passed
      const instantReversalCount = await calculateInstantReversals(mint, histTrades);
      const walletDispersionSlope = calculateWalletDispersionSlope(token, alert.createdAt);

      // --- PHASE 1 ADVANCED QUANT METRICS RECONSTRUCTION ---
      // A. Holder Retention Rate (with dust protection and temporal windows)
      const balances: Record<string, { purchased: number; current: number }> = {};
      for (const t of histTrades) {
        const wallet = t.wallet;
        if (t.side === 'buy') {
          if (!balances[wallet]) {
            balances[wallet] = { purchased: 0, current: 0 };
          }
          balances[wallet].purchased += t.amountToken;
          balances[wallet].current += t.amountToken;
        } else if (t.side === 'sell') {
          if (balances[wallet]) {
            balances[wallet].current -= t.amountToken;
          }
        }
      }

      let holdersStillHolding = 0;
      const uniqueBuyersList = Object.keys(balances);
      for (const wallet of uniqueBuyersList) {
        const b = balances[wallet];
        const minThreshold = Math.max(b.purchased * 0.25, 10000);
        if (b.current >= minThreshold) {
          holdersStillHolding++;
        }
      }
      const retainedRatio = uniqueBuyersList.length > 0 ? holdersStillHolding / uniqueBuyersList.length : 1.0;

      // Temporal retention buckets
      const getTemporalRetention = (windowMs: number) => {
        const windowStart = new Date(alert.createdAt.getTime() - windowMs);
        const buyerFirstBuy: Record<string, Date> = {};
        for (const t of histTrades) {
          if (t.side === 'buy' && !buyerFirstBuy[t.wallet]) {
            buyerFirstBuy[t.wallet] = t.timestamp;
          }
        }
        const windowBuyers = Object.keys(balances).filter(w => buyerFirstBuy[w] && buyerFirstBuy[w] >= windowStart);
        if (windowBuyers.length === 0) return 1.0;
        let heldCount = 0;
        for (const w of windowBuyers) {
          const b = balances[w];
          const minThreshold = Math.max(b.purchased * 0.25, 10000);
          if (b.current >= minThreshold) {
            heldCount++;
          }
        }
        return heldCount / windowBuyers.length;
      };
      const holderRetention_5m = getTemporalRetention(5 * 60 * 1000);
      const holderRetention_15m = getTemporalRetention(15 * 60 * 1000);
      const holderRetention_30m = getTemporalRetention(30 * 60 * 1000);

      // B. Sell Pressure Sigmoid Penalty
      const recentWindow5m = 5 * 60 * 1000;
      const trades5m = histTrades.filter(t => alert.createdAt.getTime() - t.timestamp.getTime() <= recentWindow5m);
      let buyVol5m = 0;
      let sellVol5m = 0;
      for (const t of trades5m) {
        if (t.side === 'buy') buyVol5m += t.amountSol;
        else if (t.side === 'sell') sellVol5m += t.amountSol;
      }
      const totalVol5m = buyVol5m + sellVol5m;
      const sellPressure = totalVol5m > 0 ? sellVol5m / totalVol5m : 0.0;
      const sellPressurePenalty = 1.0 / (1.0 + Math.exp(-(sellPressure - 0.45) * 10));

      // C. Early Holder Churn & Confidence Dampener
      const launchTime = histTrades[0]?.timestamp || token.firstSeenAt || alert.createdAt;
      const endOfFirst15m = new Date(launchTime.getTime() + 15 * 60 * 1000);
      const tradesFirst15m = histTrades.filter(t => t.timestamp.getTime() <= endOfFirst15m.getTime());
      
      const balancesFirst15m: Record<string, { purchased: number; current: number }> = {};
      for (const t of tradesFirst15m) {
        const wallet = t.wallet;
        if (t.side === 'buy') {
          if (!balancesFirst15m[wallet]) {
            balancesFirst15m[wallet] = { purchased: 0, current: 0 };
          }
          balancesFirst15m[wallet].purchased += t.amountToken;
          balancesFirst15m[wallet].current += t.amountToken;
        } else if (t.side === 'sell') {
          if (balancesFirst15m[wallet]) {
            balancesFirst15m[wallet].current -= t.amountToken;
          }
        }
      }
      
      const walletsEnteredFirst15m = Object.keys(balancesFirst15m).length;
      let walletsExitedFirst15m = 0;
      for (const w of Object.keys(balancesFirst15m)) {
        const b = balancesFirst15m[w];
        const minThreshold = Math.max(b.purchased * 0.25, 10000);
        if (b.current < minThreshold) {
          walletsExitedFirst15m++;
        }
      }
      
      const earlyChurn = walletsExitedFirst15m / Math.max(walletsEnteredFirst15m, 10);
      let churnConfidence = 1.0;
      if (walletsEnteredFirst15m < 10) {
        churnConfidence = 0.7;
      }

      // D. Dev Instant Dump Detector
      const creator = token.creator;
      const endOfFirst10m = new Date(launchTime.getTime() + 10 * 60 * 1000);
      const creatorTrades10m = histTrades.filter(t => t.wallet === creator && t.timestamp.getTime() <= endOfFirst10m.getTime());
      
      let creatorPurchased = 0;
      let creatorSold = 0;
      for (const t of creatorTrades10m) {
        if (t.side === 'buy') {
          creatorPurchased += t.amountToken;
        } else if (t.side === 'sell') {
          creatorSold += t.amountToken;
        }
      }
      const creatorInitialHolding = creatorPurchased > 0 ? creatorPurchased : 1000000000;
      const devSoldPercent = creatorSold / creatorInitialHolding;
      let isDevInstantDump = false;
      if (creatorPurchased > 0) {
        isDevInstantDump = (creatorSold / creatorPurchased) > 0.5;
      } else {
        isDevInstantDump = creatorSold > 100000000; // 100M tokens
      }

      // E. Reconstruct momentumScore and V6 Iterations
      const momentumScore = alert.scoreSnapshot.momentumScore ? alert.scoreSnapshot.momentumScore / 100 : (alert.scoreSnapshot.alphaScore / 100);
      
      let qualityScore = retainedRatio;
      qualityScore = qualityScore * (1.0 - earlyChurn * churnConfidence);
      if (isDevInstantDump) {
        qualityScore = 0.0;
      }
      
      const sustainabilityScore = (holderRetention_5m + holderRetention_15m + holderRetention_30m) / 3;
      const pressureMultiplier = 1.0 - sellPressurePenalty;

      // Iteration 0: Momentum 55%, Quality 25%, Sustainability 20%
      const alphaScoreV6_iter0 = (momentumScore * 0.55 + qualityScore * 0.25 + sustainabilityScore * 0.20) * pressureMultiplier;
      // Iteration 1: Momentum 45%, Quality 30%, Sustainability 25%
      const alphaScoreV6_iter1 = (momentumScore * 0.45 + qualityScore * 0.30 + sustainabilityScore * 0.25) * pressureMultiplier;
      // Iteration 2: Momentum 35%, Quality 35%, Sustainability 30%
      const alphaScoreV6_iter2 = (momentumScore * 0.35 + qualityScore * 0.35 + sustainabilityScore * 0.30) * pressureMultiplier;

      // Net Holder Growth & Organic Growth (Phase 2)
      const netHolderGrowth5m = calculateNetHolderGrowth(histTrades, alert.createdAt, 5 * 60 * 1000);
      const netHolderGrowth15m = calculateNetHolderGrowth(histTrades, alert.createdAt, 15 * 60 * 1000);
      const netHolderGrowth30m = calculateNetHolderGrowth(histTrades, alert.createdAt, 30 * 60 * 1000);

      const g5 = 1 / (1 + Math.exp(-netHolderGrowth5m / 5));
      const g15 = 1 / (1 + Math.exp(-netHolderGrowth15m / 10));
      const g30 = 1 / (1 + Math.exp(-netHolderGrowth30m / 15));
      const organicGrowth = 0.5 * g5 + 0.3 * g15 + 0.2 * g30;
      const devScore = Math.max(0, 1.0 - devSoldPercent);

      const ageMinutes = (alert.createdAt.getTime() - new Date(token.firstSeenAt).getTime()) / (60 * 1000);

      dataset.push({
        mint,
        symbol: token.symbol,
        roi24h: alert.roiSnapshots!.roi24h,
        alertType: alert.alertType,
        createdAt: alert.createdAt,
        finalScoreV4,
        finalScoreV5,
        lowerBoundScore,
        sigma,
        ageScore: microResult.ageScore,
        entropyScore: tradeSizeEntropyVal,
        activityScore: microResult.activityScore,
        overlapScore: crossTokenOverlap,
        spamIndex,
        delta,
        instantReversalCount,
        walletDispersionSlope,
        originalRisk: riskScore,
        alphaScoreV6_iter0,
        alphaScoreV6_iter1,
        alphaScoreV6_iter2,
        retainedRatio,
        earlyChurn,
        sellPressure,
        isDevInstantDump,
        devScore,
        netHolderGrowth5m,
        netHolderGrowth15m,
        netHolderGrowth30m,
        organicGrowth,
        ageMinutes
      });

    } catch (err: any) {
      // Fail silently for corrupted historical records
    }
  }

  console.log(`\nReconstructed ${dataset.length} alerts successfully. Starting statistical calculations...`);

  // Chronological splits for walk-forward validation:
  const totalCount = dataset.length;
  const trainCount = Math.floor(totalCount * 0.60);
  const valCount = Math.floor(totalCount * 0.20);

  const trainSet = dataset.slice(0, trainCount);
  const valSet = dataset.slice(trainCount, trainCount + valCount);
  const testSet = dataset.slice(trainCount + valCount);

  // Strategy evaluator helper
  const evaluateStrategy = (set: any[], name: string, scoreKey: string, threshold: number, minAge = 0) => {
    let fired: any[] = [];
    if (scoreKey === 'V4') {
      fired = set.filter(item => item.alertType === 'high_conviction' && (item.ageMinutes ?? 0) >= minAge);
    } else if (scoreKey === 'V5') {
      fired = set.filter(item => {
        return item.lowerBoundScore >= 0.44 &&
               item.originalRisk <= 0.50 &&
               item.instantReversalCount === 0 &&
               item.walletDispersionSlope > 0 &&
               (item.ageMinutes ?? 0) >= minAge;
      });
    } else {
      // V6 iterations
      fired = set.filter(item => {
        return item[scoreKey] >= threshold &&
               item.originalRisk <= 0.50 &&
               item.instantReversalCount === 0 &&
               item.walletDispersionSlope > 0 &&
               (item.ageMinutes ?? 0) >= minAge;
      });
    }

    const count = fired.length;
    const meanRoi = count > 0 ? fired.reduce((sum, item) => sum + item.roi24h, 0) / count : 0.0;
    const wins = fired.filter(item => item.roi24h >= 20).length;
    const winRate = count > 0 ? (wins / count) * 100 : 0.0;

    return { name, count, meanRoi, winRate };
  };

  const printEvaluation = (setName: string, set: any[]) => {
    console.log(`\n=== Walk-Forward Set: ${setName} (${set.length} alerts) ===`);
    console.log(`| Strategy | Alerts Fired | ROI Promedio | Win Rate (>20%) |`);
    console.log(`|----------|--------------|--------------|-----------------|`);
    
    const v4 = evaluateStrategy(set, 'V4 (Historical)', 'V4', 0.44);
    console.log(`| ${v4.name} | ${v4.count} | ${v4.meanRoi.toFixed(2)}% | ${v4.winRate.toFixed(2)}% |`);
    
    const v5 = evaluateStrategy(set, 'V5 (CI Gated)', 'V5', 0.44);
    console.log(`| ${v5.name} | ${v5.count} | ${v5.meanRoi.toFixed(2)}% | ${v5.winRate.toFixed(2)}% |`);
    
    const v6_0 = evaluateStrategy(set, 'V6 Iter 0 (M=55, Q=25, S=20)', 'alphaScoreV6_iter0', 0.44);
    console.log(`| ${v6_0.name} | ${v6_0.count} | ${v6_0.meanRoi.toFixed(2)}% | ${v6_0.winRate.toFixed(2)}% |`);
    
    const v6_1 = evaluateStrategy(set, 'V6 Iter 1 (M=45, Q=30, S=25)', 'alphaScoreV6_iter1', 0.44);
    console.log(`| ${v6_1.name} | ${v6_1.count} | ${v6_1.meanRoi.toFixed(2)}% | ${v6_1.winRate.toFixed(2)}% |`);
    
    const v6_2 = evaluateStrategy(set, 'V6 Iter 2 (M=35, Q=35, S=30)', 'alphaScoreV6_iter2', 0.44);
    console.log(`| ${v6_2.name} | ${v6_2.count} | ${v6_2.meanRoi.toFixed(2)}% | ${v6_2.winRate.toFixed(2)}% |`);

    for (const ageLimit of [0, 3, 5]) {
      console.log(`\n--- Threshold Sweep (minAge = ${ageLimit} min) for V6 Iter 1 on ${setName} ---`);
      console.log(`| Threshold | Alerts Fired | ROI Promedio | Win Rate (>20%) |`);
      console.log(`|-----------|--------------|--------------|-----------------|`);
      for (let th = 0.40; th <= 0.70; th += 0.05) {
        const v6_th = evaluateStrategy(set, `V6 Iter 1`, 'alphaScoreV6_iter1', th, ageLimit);
        console.log(`| th=${th.toFixed(2)} | ${v6_th.count} | ${v6_th.meanRoi.toFixed(2)}% | ${v6_th.winRate.toFixed(2)}% |`);
      }
    }
  };

  printEvaluation('TRAIN (60%)', trainSet);
  printEvaluation('VALIDATION (20%)', valSet);
  printEvaluation('TEST (20%)', testSet);
  printEvaluation('OVERALL (100%)', dataset);

  // Write markdown report
  const reportPath = '/root/.gemini/antigravity-ide/brain/2628adac-e9d9-4976-aaf3-568ff7f1e0e4/backtest_results.md';
  
  const getMarkdownTable = (setName: string, set: any[]) => {
    const v4 = evaluateStrategy(set, 'V4 (Historical)', 'V4', 0.44);
    const v5 = evaluateStrategy(set, 'V5 (CI Gated)', 'V5', 0.44);
    const v6_0 = evaluateStrategy(set, 'V6 Iter 0 (M=55, Q=25, S=20)', 'alphaScoreV6_iter0', 0.44);
    const v6_1 = evaluateStrategy(set, 'V6 Iter 1 (M=45, Q=30, S=25)', 'alphaScoreV6_iter1', 0.44);
    const v6_2 = evaluateStrategy(set, 'V6 Iter 2 (M=35, Q=35, S=30)', 'alphaScoreV6_iter2', 0.44);
    
    return `### Set: ${setName} (${set.length} Alertas)
| Estrategia | Alertas Emitidas | ROI Promedio (+24h) | Win Rate (>20%) |
|------------|------------------|---------------------|-----------------|
| **V4 (Historical)** | ${v4.count} | ${v4.meanRoi.toFixed(2)}% | ${v4.winRate.toFixed(2)}% |
| **V5 (CI Gated)** | ${v5.count} | ${v5.meanRoi.toFixed(2)}% | ${v5.winRate.toFixed(2)}% |
| **V6 Iter 0** | ${v6_0.count} | ${v6_0.meanRoi.toFixed(2)}% | ${v6_0.winRate.toFixed(2)}% |
| **V6 Iter 1** | ${v6_1.count} | ${v6_1.meanRoi.toFixed(2)}% | ${v6_1.winRate.toFixed(2)}% |
| **V6 Iter 2** | ${v6_2.count} | ${v6_2.meanRoi.toFixed(2)}% | ${v6_2.winRate.toFixed(2)}% |
`;
  };

    // Sort dataset to get best/worst alerts
  const sortedByRoi = [...dataset].sort((a, b) => b.roi24h - a.roi24h);
  const top20Best = sortedByRoi.slice(0, 20);
  const top20Worst = sortedByRoi.slice(-20).reverse();

  const getAlertsMarkdownTable = (list: any[]) => {
    let md = `| Token | ROI 24h | V6 Score | Edad (m) | Retención | Presión Venta | Churn | Crec. Orgánico | Dev Score |\n`;
    md += `|-------|---------|----------|----------|-----------|---------------|-------|----------------|-----------|\n`;
    for (const item of list) {
      md += `| ${item.symbol} | ${item.roi24h.toFixed(2)}% | ${(item.alphaScoreV6_iter1 * 100).toFixed(0)} | ${(item.ageMinutes ?? 0).toFixed(1)}m | ${(item.retainedRatio).toFixed(2)} | ${(item.sellPressure).toFixed(2)} | ${(item.earlyChurn).toFixed(2)} | ${(item.organicGrowth).toFixed(2)} | ${(item.devScore).toFixed(2)} |\n`;
    }
    return md;
  };

  const reportContent = `# RADAR — Reporte de Backtesting Cuantitativo (Tier 3 V6.0 Phase 2)

**Fecha**: ${new Date().toISOString().slice(0, 10)}
**Auditor**: Senior Quant Researcher / ML Engineer
**Dataset**: ${dataset.length} Alertas Reconstruidas de MongoDB (Historial Real)

---

## 1. Validación Walk-Forward (Seguridad Estadística)

${getMarkdownTable('TRAIN (60%)', trainSet)}

${getMarkdownTable('VALIDATION (20%)', valSet)}

${getMarkdownTable('TEST (20%)', testSet)}

${getMarkdownTable('OVERALL (100%)', dataset)}

---

## 2. Análisis de Métricas Reconstruidas (Phase 2)

### A. Net Holder Growth y Crecimiento Orgánico
Las métricas de flujo neto de holders en ventanas deslizantes de 5m, 15m y 30m nos proveen visibilidad sobre el ritmo de acumulación. La combinación de las ones a través de sigmoides configurables en el puntaje de \`organicGrowth\` permite ponderar el momentum temprano sin ignorar la supervivencia a mayor plazo.

### B. Feature Attribution Logging y Persistencia
Al guardar el set completo de features en cada alerta, aseguramos la disponibilidad de datos de entrenamiento para futuros clasificadores lineales o basados en árboles (XGBoost / LightGBM) sin necesidad de re-procesar transacciones históricas.

---

## 3. Top 20 Mejores Alertas (V6 Iteración 1)
${getAlertsMarkdownTable(top20Best)}

---

## 4. Top 20 Peores Alertas (V6 Iteración 1)
${getAlertsMarkdownTable(top20Worst)}
`;

  fs.writeFileSync(reportPath, reportContent);
  console.log(`\n✅ Detailed markdown report successfully written to: ${reportPath}`);

  // Also print best and worst tables to console for immediate diagnostics
  console.log('\n=== TOP 20 BEST ALERTS V6 ===');
  console.log(getAlertsMarkdownTable(top20Best));

  console.log('\n=== TOP 20 WORST ALERTS V6 ===');
  console.log(getAlertsMarkdownTable(top20Worst));

  process.exit(0);
}

// Reconstruct instant reversal count from historical trade snapshot
async function calculateInstantReversals(mint: string, trades: any[]): Promise<number> {
  let reversals = 0;
  const times: Record<string, { firstBuy?: Date; firstSell?: Date }> = {};
  for (const t of trades) {
    if (!times[t.wallet]) times[t.wallet] = {};
    if (t.side === 'buy' && !times[t.wallet].firstBuy) {
      times[t.wallet].firstBuy = t.timestamp;
    } else if (t.side === 'sell' && !times[t.wallet].firstSell) {
      times[t.wallet].firstSell = t.timestamp;
    }
  }
  for (const w of Object.keys(times)) {
    const t = times[w];
    if (t.firstBuy && t.firstSell) {
      const diff = t.firstSell.getTime() - t.firstBuy.getTime();
      if (diff >= 0 && diff < 120 * 1000) reversals++;
    }
  }
  return reversals;
}

// Reconstruct wallet dispersion slope from metrics
function calculateWalletDispersionSlope(token: any, alertTime: Date): number {
  if (!token.metrics || token.metrics.length < 2) return 1;
  const pastMetrics = token.metrics.filter((m: any) => new Date(m.timestamp).getTime() <= alertTime.getTime());
  if (pastMetrics.length < 2) return 1;
  const latest = pastMetrics[pastMetrics.length - 1];
  const prev = pastMetrics[pastMetrics.length - 2];
  const diffTime = (new Date(latest.timestamp).getTime() - new Date(prev.timestamp).getTime()) / 1000;
  return diffTime > 0 ? (latest.holders - prev.holders) / diffTime : (latest.holders - prev.holders);
}

main().catch(err => {
  console.error('Fatal error in backtester:', err);
  process.exit(1);
});
