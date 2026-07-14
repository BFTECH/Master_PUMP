import mongoose from 'mongoose';
import Alert from './models/Alert';
import DecisionTrace from './models/DecisionTrace';
import { config } from './shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to DB');

  // Find alerts with actualRoi >= 10 (1000%) or peakRoi >= 10
  const moons = await Alert.find({
    $or: [{ actualRoi: { $gte: 10 } }, { peakRoi: { $gte: 10 } }]
  }).sort({ createdAt: -1 }).limit(50).lean();

  console.log(`Found ${moons.length} MOON alerts.`);

  if (moons.length === 0) {
    process.exit(0);
  }

  const tokenMints = moons.map(m => m.tokenMint);
  const traces = await DecisionTrace.find({ token: { $in: tokenMints } }).lean();
  const tracesByToken = new Map(traces.map(t => [t.token, t]));

  const summary = {
    avgAlphaScore: 0,
    avgRiskScore: 0,
    avgBuyVelocity: 0,
    avgSmartMoney: 0,
    avgMarketcap: 0,
    avgLiquidityAtDecision: 0,
    avgTokenAgeMs: 0,
    avgWalletOverlap: 0,
    gatesPassed: { rug: 0, wallet: 0, liquidity: 0, momentum: 0 }
  };
  
  let validTraces = 0;

  for (const moon of moons) {
    summary.avgAlphaScore += moon.scoreSnapshot.alphaScore || 0;
    summary.avgRiskScore += moon.scoreSnapshot.riskScore || 0;
    summary.avgBuyVelocity += moon.scoreSnapshot.buyVelocity || 0;
    summary.avgSmartMoney += moon.scoreSnapshot.smartMoneyCount || 0;
    summary.avgMarketcap += moon.marketcapAtAlert || 0;

    const trace = tracesByToken.get(moon.tokenMint);
    if (trace) {
      validTraces++;
      summary.avgLiquidityAtDecision += trace.liquidityAtDecision || 0;
      summary.avgTokenAgeMs += trace.tokenAgeAtDecisionMs || 0;
      summary.avgWalletOverlap += trace.walletOverlap || 0;
      
      const gates = trace.best?.gates;
      if (gates) {
        if (gates.rugPassed) summary.gatesPassed.rug++;
        if (gates.walletPassed) summary.gatesPassed.wallet++;
        if (gates.liquidityPassed) summary.gatesPassed.liquidity++;
        if (gates.momentumPassed) summary.gatesPassed.momentum++;
      }
    }
  }

  const N = moons.length;
  console.log('\n--- MOON SIGNALS COMMON FEATURES ---');
  console.log(`Average Alpha Score: ${(summary.avgAlphaScore / N).toFixed(2)}`);
  console.log(`Average Risk Score: ${(summary.avgRiskScore / N).toFixed(2)}`);
  console.log(`Average Buy Velocity: ${(summary.avgBuyVelocity / N).toFixed(2)}`);
  console.log(`Average Smart Money Count: ${(summary.avgSmartMoney / N).toFixed(2)}`);
  console.log(`Average Marketcap at Alert: $${(summary.avgMarketcap / N).toFixed(2)}`);
  
  if (validTraces > 0) {
    console.log(`Average Liquidity: $${(summary.avgLiquidityAtDecision / validTraces).toFixed(2)}`);
    console.log(`Average Token Age at Decision: ${(summary.avgTokenAgeMs / validTraces / 1000).toFixed(1)} s`);
    console.log(`Average Wallet Overlap: ${(summary.avgWalletOverlap / validTraces).toFixed(2)}`);
    
    console.log('\nGates Passed (Percentage of Valid Traces):');
    console.log(`rugPassed: ${((summary.gatesPassed.rug / validTraces) * 100).toFixed(2)}%`);
    console.log(`walletPassed: ${((summary.gatesPassed.wallet / validTraces) * 100).toFixed(2)}%`);
    console.log(`liquidityPassed: ${((summary.gatesPassed.liquidity / validTraces) * 100).toFixed(2)}%`);
    console.log(`momentumPassed: ${((summary.gatesPassed.momentum / validTraces) * 100).toFixed(2)}%`);
  }

  console.log('\nSample MOON Signals data:');
  for (const moon of moons.slice(0, 5)) {
    console.log(`Token: ${moon.tokenMint}`);
    console.log(`- ROI: ${moon.actualRoi ? (moon.actualRoi * 100).toFixed(2) : '?'}%`);
    console.log(`- Peak ROI: ${moon.peakRoi ? (moon.peakRoi * 100).toFixed(2) : '?'}%`);
    console.log(`- Scores: Alpha=${moon.scoreSnapshot.alphaScore}, Risk=${moon.scoreSnapshot.riskScore}, Velocity=${moon.scoreSnapshot.buyVelocity}, SmartMoney=${moon.scoreSnapshot.smartMoneyCount}`);
    const t = tracesByToken.get(moon.tokenMint);
    if (t) {
      console.log(`- Trace: Liquidity=$${t.liquidityAtDecision}, Age=${t.tokenAgeAtDecisionMs/1000}s, WalletOverlap=${t.walletOverlap}`);
    }
    console.log('');
  }

  process.exit(0);
}
run().catch(console.error);
