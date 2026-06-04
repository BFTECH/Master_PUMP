import mongoose from 'mongoose';
import Token from './src/models/Token';
import Trade from './src/models/Trade';
import SmartWallet from './src/models/SmartWallet';
import Alert from './src/models/Alert';
import { getSystemConfig } from './src/models/SystemConfig';
import { ScoreWeightsManager } from './src/engines/alpha/ScoreWeights';
import { config } from './src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const sysConfig = await getSystemConfig();
  const weights = await ScoreWeightsManager.getWeights();

  console.log('--- Configuración del Sistema ---');
  console.log('Pesos:', weights);
  console.log('Decay Half-Lives:', {
    walletQuality: sysConfig.walletQualityHalfLifeMs ?? 3600000,
    liquidity: sysConfig.liquidityHalfLifeMs ?? 900000,
    holderDist: sysConfig.holderDistHalfLifeMs ?? 14400000
  });
  console.log('Sigmoid params:', {
    sensitivity: sysConfig.riskSigmoidSensitivity ?? 8,
    center: sysConfig.riskSigmoidCenter ?? 0.45
  });
  console.log('Base Gamma:', sysConfig.riskGamma ?? 2.0);

  // 1. Calcular p_hat globalmente
  let p_hat = 0.5;
  try {
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
    const recentAlerts = await Alert.find({
      createdAt: { $gte: sixHoursAgo },
      'roiSnapshots.roi1h': { $exists: true }
    });
    const n = recentAlerts.length;
    const alpha = 2;
    if (n >= 1) {
      const survivors = recentAlerts.filter(a => (a.roiSnapshots?.roi1h ?? 0) > -90).length;
      p_hat = (survivors + alpha) / (n + 2 * alpha);
    }
  } catch (err: any) {
    console.error('Error calculating p_hat:', err.message);
  }
  const rho = Math.max(0.0, Math.min(1.0, 1.0 - p_hat));
  console.log(`\nCálculo Global: p_hat (Survival Rate) = ${p_hat.toFixed(4)} | rho (Market Risk) = ${rho.toFixed(4)}\n`);

  // 2. Fetch top 20 tokens by alphaScore
  const tokens = await Token.find({ alphaScore: { $gt: 0 } })
    .sort({ alphaScore: -1 })
    .limit(20);

  console.log(`Reconstruyendo cálculo para los TOP ${tokens.length} TOKENS por Alpha Score:\n`);

  for (const t of tokens) {
    const mint = t.mint;
    const rugScore = t.riskScore || 0;

    // --- RECONSTRUCCIÓN DE FACTORES POSITIVOS ---

    // Factor A: Wallet Quality
    const uniqueBuyers = await Trade.distinct('wallet', { mint, side: 'buy' });
    let walletQuality = 0.3;
    let smartMoneyCount = 0;
    if (uniqueBuyers.length > 0) {
      const smartWallets = await SmartWallet.find({ wallet: { $in: uniqueBuyers } });
      smartMoneyCount = smartWallets.length;
      if (smartWallets.length > 0) {
        const sumScores = smartWallets.reduce((sum, w) => sum + (w.entryScore || 50), 0);
        walletQuality = (sumScores / smartWallets.length) / 100;
      }
    }

    // Factor B: Buy Velocity
    const buyVelocityNormalized = Math.min(1.0, (t.buyVelocity || 0) / 50);

    // Factor C: Liquidity Growth
    let liquidityGrowth = 0.0;
    if (t.metrics && t.metrics.length > 1) {
      const fiveMinAgo = Date.now() - 5 * 60 * 1000;
      let oldSnapshot = t.metrics[0];
      let minDiff = Math.abs(t.metrics[0].timestamp.getTime() - fiveMinAgo);
      for (const m of t.metrics) {
        const diff = Math.abs(m.timestamp.getTime() - fiveMinAgo);
        if (diff < minDiff) {
          minDiff = diff;
          oldSnapshot = m;
        }
      }
      const oldLiq = oldSnapshot.liquidity || 4500;
      const currentLiq = t.liquidity || 4500;
      const growth = oldLiq > 0 ? (currentLiq - oldLiq) / oldLiq : 0;
      liquidityGrowth = Math.max(0, Math.min(1.0, growth));
    }

    // Factor D: Holder Distribution
    const trades = await Trade.find({ mint }).sort({ timestamp: 1 });
    const balances: Record<string, number> = {};
    for (const tr of trades) {
      if (!balances[tr.wallet]) balances[tr.wallet] = 0;
      if (tr.side === 'buy') {
        balances[tr.wallet] += tr.amountToken;
      } else {
        balances[tr.wallet] -= tr.amountToken;
      }
    }
    const sortedBalances = Object.values(balances).filter(b => b > 0.01).sort((a, b) => b - a);
    const top3Sum = sortedBalances.slice(0, 3).reduce((sum, val) => sum + val, 0);
    const totalSupply = 1000000000;
    const top3Ratio = top3Sum / totalSupply;
    const holderDistribution = Math.max(0, 1 - top3Ratio);

    // Factor E: Momentum
    const rawMomentum = t.momentum || 0;
    const momentumNormalized = 0.5 * (1 + Math.tanh(0.2 * rawMomentum));

    // Factor F & G: Narrative & Market Conditions
    const narrative = 0.5;
    const marketConditions = 0.5;

    // Decaimiento Estructural
    const ageMs = Date.now() - t.firstSeenAt.getTime();
    const hQuality = sysConfig.walletQualityHalfLifeMs ?? 3600000;
    const hLiquidity = sysConfig.liquidityHalfLifeMs ?? 900000;
    const hHolder = sysConfig.holderDistHalfLifeMs ?? 14400000;

    const decayQuality = Math.pow(2, -ageMs / hQuality);
    const decayLiquidity = Math.pow(2, -ageMs / hLiquidity);
    const decayHolder = Math.pow(2, -ageMs / hHolder);

    const walletQualityDecayed = walletQuality * decayQuality;
    const liquidityGrowthDecayed = liquidityGrowth * decayLiquidity;
    const holderDistributionDecayed = holderDistribution * decayHolder;

    const positiveScore = 
      (walletQualityDecayed * weights.walletQuality) +
      (buyVelocityNormalized * weights.buyVelocity) +
      (liquidityGrowthDecayed * weights.liquidityGrowth) +
      (holderDistributionDecayed * weights.holderDistribution) +
      (momentumNormalized * weights.momentum) +
      (narrative * weights.narrative) +
      (marketConditions * weights.marketConditions);

    // --- RECONSTRUCCIÓN DE COMPONENTE DE RIESGO ---
    const w_empirical = Math.min(1.0, ageMs / (5 * 60 * 1000));
    const R_prior = 0.20 + (0.40 * rho);
    const R_empirical = rugScore / 100;
    const R_raw = (w_empirical * R_empirical) + ((1 - w_empirical) * R_prior);

    const kSigmoid = sysConfig.riskSigmoidSensitivity ?? 8;
    const x0 = sysConfig.riskSigmoidCenter ?? 0.45;
    const R_calibrated = Math.max(0, Math.min(1.0, 1 / (1 + Math.exp(-kSigmoid * (R_raw - x0)))));

    const baseGamma = sysConfig.riskGamma ?? 2.0;
    const rawGamma = baseGamma * (0.75 + rho);
    const dynamicGamma = Math.max(0.8, Math.min(4.5, rawGamma));

    const calculatedScore = Math.round(100 * positiveScore * Math.pow(1 - R_calibrated, dynamicGamma));

    console.log(`======================================================================`);
    console.log(`TOKEN: ${t.symbol} (${t.mint})`);
    console.log(`Score Guardado: ${t.alphaScore} | Score Recalculado: ${calculatedScore}`);
    console.log(`Edad: ${(ageMs / 1000 / 60).toFixed(2)} min | Trades Reconstruidos en DB: ${trades.length}`);
    console.log(`Métricas Guardadas (Snapshots): ${t.metrics ? t.metrics.length : 0}`);
    console.log(`\nFactores Positivos (Originales -> Decaídos):`);
    console.log(`  - Wallet Quality (Factor A): ${walletQuality.toFixed(4)} -> ${walletQualityDecayed.toFixed(4)} (peso: ${weights.walletQuality}) [SmartMoney: ${smartMoneyCount}]`);
    console.log(`  - Buy Velocity (Factor B): ${buyVelocityNormalized.toFixed(4)} (peso: ${weights.buyVelocity}) [Raw buys: ${t.buyVelocity}]`);
    console.log(`  - Liquidity Growth (Factor C): ${liquidityGrowth.toFixed(4)} -> ${liquidityGrowthDecayed.toFixed(4)} (peso: ${weights.liquidityGrowth}) [Raw liq: $${t.liquidity}]`);
    console.log(`  - Holder Dist (Factor D): ${holderDistribution.toFixed(4)} -> ${holderDistributionDecayed.toFixed(4)} (peso: ${weights.holderDistribution})`);
    console.log(`  - Momentum (Factor E): ${momentumNormalized.toFixed(4)} (peso: ${weights.momentum}) [Raw momentum: ${t.momentum}]`);
    console.log(`  - Narrative / Market (Stubs): ${narrative} / ${marketConditions}`);
    console.log(`  => PositiveScore (M_decayed) = ${positiveScore.toFixed(4)}`);
    console.log(`\nFactores de Riesgo:`);
    console.log(`  - R_empirical: ${R_empirical.toFixed(4)} (rugScore: ${t.riskScore}%)`);
    console.log(`  - w_empirical: ${w_empirical.toFixed(4)}`);
    console.log(`  - R_prior: ${R_prior.toFixed(4)}`);
    console.log(`  - R_raw (prior vs empirical): ${R_raw.toFixed(4)}`);
    console.log(`  - R_calibrated (Sigmoid): ${R_calibrated.toFixed(4)}`);
    console.log(`  - dynamicGamma: ${dynamicGamma.toFixed(4)}`);
    console.log(`  => Multiplicador de Riesgo (1 - R_calibrated)^gamma = ${Math.pow(1 - R_calibrated, dynamicGamma).toFixed(4)}`);
  }

  process.exit(0);
}

run().catch(console.error);
