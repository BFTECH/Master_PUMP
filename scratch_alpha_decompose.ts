import { connectDB } from './src/utils/db';

/**
 * Diagnostic script: Decompose the Alpha Score V3 formula for the last 500 tokens
 * to identify where the score compression occurs.
 */
async function main() {
  await connectDB();

  const Token = (await import('./src/models/Token')).default;
  const Trade = (await import('./src/models/Trade')).default;
  const SmartWallet = (await import('./src/models/SmartWallet')).default;

  // Get the last 500 tokens that have been scored
  const tokens = await Token.find({
    alphaScore: { $exists: true, $gte: 1 },
    firstSeenAt: { $exists: true }
  })
    .sort({ lastUpdatedAt: -1 })
    .limit(500)
    .lean();

  console.log(`\n=== ALPHA SCORE V3 DECOMPOSITION (${tokens.length} tokens) ===\n`);

  // Default weights
  const weights = {
    walletQuality: 0.30,
    buyVelocity: 0.20,
    liquidityGrowth: 0.15,
    holderDistribution: 0.15,
    momentum: 0.10,
    narrative: 0.05,
    marketConditions: 0.05,
  };

  const results: any[] = [];

  for (const token of tokens) {
    // Factor A: Wallet Quality
    const uniqueBuyers = await Trade.distinct('wallet', { mint: token.mint, side: 'buy' });
    let walletQuality = 0.3;
    if (uniqueBuyers.length > 0) {
      const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueBuyers } });
      if (smartWallets.length > 0) {
        const sumScores = smartWallets.reduce((sum: number, w: any) => sum + (w.entryScore || 50), 0);
        walletQuality = (sumScores / smartWallets.length) / 100;
      }
    }

    // Factor B: Buy Velocity
    const buyVelocityNormalized = Math.min(1.0, (token.buyVelocity || 0) / 50);

    // Factor C: Liquidity Growth
    let liquidityGrowth = 0.0;
    if (token.metrics && token.metrics.length > 1) {
      const fiveMinAgo = Date.now() - 5 * 60 * 1000;
      let oldSnapshot = token.metrics[0];
      let minDiff = Math.abs(token.metrics[0].timestamp.getTime() - fiveMinAgo);
      for (const m of token.metrics) {
        const diff = Math.abs(m.timestamp.getTime() - fiveMinAgo);
        if (diff < minDiff) {
          minDiff = diff;
          oldSnapshot = m;
        }
      }
      const oldLiq = oldSnapshot.liquidity || 4500;
      const currentLiq = token.liquidity || 4500;
      const growth = oldLiq > 0 ? (currentLiq - oldLiq) / oldLiq : 0;
      liquidityGrowth = Math.max(0, Math.min(1.0, growth));
    }

    // Factor D: Holder Distribution
    const trades = await Trade.find({ mint: token.mint }).sort({ timestamp: 1 }).lean();
    const balances: Record<string, number> = {};
    for (const t of trades) {
      if (!balances[t.wallet]) balances[t.wallet] = 0;
      if (t.side === 'buy') balances[t.wallet] += t.amountToken;
      else balances[t.wallet] -= t.amountToken;
    }
    const sortedBalances = Object.values(balances).filter(b => b > 0.01).sort((a, b) => b - a);
    const top3Sum = sortedBalances.slice(0, 3).reduce((sum, val) => sum + val, 0);
    const totalSupply = 1000000000;
    const top3Ratio = top3Sum / totalSupply;
    const holderDistribution = Math.max(0, 1 - top3Ratio);

    // Factor E: Momentum
    const rawMomentum = token.momentum || 0;
    const momentumNormalized = 0.5 * (1 + Math.tanh(0.2 * rawMomentum));

    // Stubs
    const narrative = 0.5;
    const marketConditions = 0.5;

    // Decay
    const ageMs = Date.now() - token.firstSeenAt.getTime();
    const ageMin = ageMs / 60000;
    const decayQuality = Math.pow(2, -ageMs / 3600000);
    const decayLiquidity = Math.pow(2, -ageMs / 900000);
    const decayHolder = Math.pow(2, -ageMs / 14400000);

    const walletQualityDecayed = walletQuality * decayQuality;
    const liquidityGrowthDecayed = liquidityGrowth * decayLiquidity;
    const holderDistributionDecayed = holderDistribution * decayHolder;

    // Weighted contributions (BEFORE decay)
    const contrib_wq_raw = walletQuality * weights.walletQuality;
    const contrib_bv = buyVelocityNormalized * weights.buyVelocity;
    const contrib_lg_raw = liquidityGrowth * weights.liquidityGrowth;
    const contrib_hd_raw = holderDistribution * weights.holderDistribution;
    const contrib_m = momentumNormalized * weights.momentum;
    const contrib_n = narrative * weights.narrative;
    const contrib_mc = marketConditions * weights.marketConditions;

    const positiveScoreRaw = contrib_wq_raw + contrib_bv + contrib_lg_raw + contrib_hd_raw + contrib_m + contrib_n + contrib_mc;

    // Weighted contributions (AFTER decay)
    const contrib_wq_dec = walletQualityDecayed * weights.walletQuality;
    const contrib_lg_dec = liquidityGrowthDecayed * weights.liquidityGrowth;
    const contrib_hd_dec = holderDistributionDecayed * weights.holderDistribution;

    const positiveScoreDecayed = contrib_wq_dec + contrib_bv + contrib_lg_dec + contrib_hd_dec + contrib_m + contrib_n + contrib_mc;

    // Risk
    const rugScore = token.riskScore || 0;
    const R_empirical = rugScore / 100;
    const w_empirical = Math.min(1.0, ageMs / (5 * 60 * 1000));
    const R_prior = 0.20 + (0.40 * 0.5); // rho ≈ 0.5
    const R_raw = (w_empirical * R_empirical) + ((1 - w_empirical) * R_prior);
    const R_calibrated = Math.max(0, Math.min(1.0, 1 / (1 + Math.exp(-8 * (R_raw - 0.45)))));

    const dynamicGamma = Math.max(0.8, Math.min(4.5, 2.0 * (0.75 + 0.5)));
    const riskMultiplier = Math.pow(1 - R_calibrated, dynamicGamma);
    const finalScore = Math.round(100 * positiveScoreDecayed * riskMultiplier);

    results.push({
      symbol: token.symbol,
      ageMin: Math.round(ageMin),
      // Raw factors
      walletQuality: walletQuality.toFixed(3),
      buyVelocity: buyVelocityNormalized.toFixed(3),
      liquidityGrowth: liquidityGrowth.toFixed(3),
      holderDistribution: holderDistribution.toFixed(3),
      momentumNorm: momentumNormalized.toFixed(3),
      // Decays
      decayQuality: decayQuality.toFixed(4),
      decayLiquidity: decayLiquidity.toFixed(4),
      decayHolder: decayHolder.toFixed(4),
      // Scores
      positiveScoreRaw: positiveScoreRaw.toFixed(4),
      positiveScoreDecayed: positiveScoreDecayed.toFixed(4),
      // Risk
      rugScore,
      R_calibrated: R_calibrated.toFixed(4),
      riskMultiplier: riskMultiplier.toFixed(4),
      finalScore,
      storedAlpha: token.alphaScore,
    });
  }

  // === STATISTICAL SUMMARY ===
  const psRaw = results.map(r => parseFloat(r.positiveScoreRaw));
  const psDecayed = results.map(r => parseFloat(r.positiveScoreDecayed));
  const riskMults = results.map(r => parseFloat(r.riskMultiplier));
  const finals = results.map(r => r.finalScore);

  function stats(arr: number[]) {
    const sorted = [...arr].sort((a, b) => a - b);
    const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
    const p10 = sorted[Math.floor(arr.length * 0.1)];
    const p50 = sorted[Math.floor(arr.length * 0.5)];
    const p90 = sorted[Math.floor(arr.length * 0.9)];
    const p95 = sorted[Math.floor(arr.length * 0.95)];
    const max = sorted[sorted.length - 1];
    const min = sorted[0];
    return { mean: mean.toFixed(4), min: min.toFixed(4), p10: p10.toFixed(4), p50: p50.toFixed(4), p90: p90.toFixed(4), p95: p95.toFixed(4), max: max.toFixed(4) };
  }

  // Factor-level breakdown stats
  const wqRaw = results.map(r => parseFloat(r.walletQuality));
  const bv = results.map(r => parseFloat(r.buyVelocity));
  const lg = results.map(r => parseFloat(r.liquidityGrowth));
  const hd = results.map(r => parseFloat(r.holderDistribution));
  const mn = results.map(r => parseFloat(r.momentumNorm));
  const ages = results.map(r => r.ageMin);
  const decQ = results.map(r => parseFloat(r.decayQuality));
  const decL = results.map(r => parseFloat(r.decayLiquidity));
  const decH = results.map(r => parseFloat(r.decayHolder));

  console.log('=== RAW FACTOR DISTRIBUTIONS (before decay, before weights) ===');
  console.log('walletQuality:      ', stats(wqRaw));
  console.log('buyVelocity:        ', stats(bv));
  console.log('liquidityGrowth:    ', stats(lg));
  console.log('holderDistribution: ', stats(hd));
  console.log('momentumNormalized: ', stats(mn));

  console.log('\n=== AGE & DECAY DISTRIBUTIONS ===');
  console.log('age (minutes):      ', stats(ages));
  console.log('decayQuality:       ', stats(decQ));
  console.log('decayLiquidity:     ', stats(decL));
  console.log('decayHolder:        ', stats(decH));

  console.log('\n=== SCORE DISTRIBUTIONS ===');
  console.log('positiveScore RAW:     ', stats(psRaw));
  console.log('positiveScore DECAYED: ', stats(psDecayed));
  console.log('riskMultiplier:        ', stats(riskMults));
  console.log('finalScore:            ', stats(finals));

  // Show the theoretical ceiling
  const theoreticalMaxRaw = 1.0 * weights.walletQuality + 1.0 * weights.buyVelocity + 1.0 * weights.liquidityGrowth + 1.0 * weights.holderDistribution + 1.0 * weights.momentum + 1.0 * weights.narrative + 1.0 * weights.marketConditions;
  console.log(`\nTheoretical max positiveScore: ${theoreticalMaxRaw.toFixed(2)}`);
  console.log(`With perfect risk (R_cal=0): ${Math.round(100 * theoreticalMaxRaw)}`);
  console.log(`With typical risk (R_cal=0.03, gamma=2.5): ${Math.round(100 * theoreticalMaxRaw * Math.pow(0.97, 2.5))}`);

  // Top 10 scoring tokens
  const top10 = [...results].sort((a, b) => b.finalScore - a.finalScore).slice(0, 10);
  console.log('\n=== TOP 10 TOKENS ===');
  for (const t of top10) {
    console.log(`${t.symbol.padEnd(20)} Alpha=${t.finalScore} | M_raw=${t.positiveScoreRaw} M_dec=${t.positiveScoreDecayed} | Risk=${t.R_calibrated} RiskMul=${t.riskMultiplier} | Age=${t.ageMin}min | wq=${t.walletQuality} bv=${t.buyVelocity} lg=${t.liquidityGrowth} hd=${t.holderDistribution} mom=${t.momentumNorm}`);
  }

  // Worst decay cases
  const worstDecay = [...results].sort((a, b) => parseFloat(a.decayLiquidity) - parseFloat(b.decayLiquidity)).slice(0, 5);
  console.log('\n=== WORST LIQUIDITY DECAY (oldest tokens) ===');
  for (const t of worstDecay) {
    console.log(`${t.symbol.padEnd(20)} Age=${t.ageMin}min | decayQ=${t.decayQuality} decayL=${t.decayLiquidity} decayH=${t.decayHolder} | M_raw=${t.positiveScoreRaw} M_dec=${t.positiveScoreDecayed}`);
  }

  process.exit(0);
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
