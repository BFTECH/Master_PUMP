import mongoose from 'mongoose';
import Token from '../src/models/Token';
import DecisionTrace from '../src/models/DecisionTrace';
import Trade from '../src/models/Trade';
import { config } from '../src/shared/config';

async function main() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB for Deep Survivor Analysis...\n');

  // 1. Query DecisionTrace for non-collapsing tokens vs collapsing tokens
  const nonCollapsingTraces = await DecisionTrace.find({
    $or: [
      { roi24h: { $gt: 10 } },
      { maxObservedRoi24h: { $gt: 50 } },
      { finalOutcome: { $in: ['SURVIVED', 'WINNER', 'MOONSHOT'] } }
    ]
  }).lean();

  const collapsingTraces = await DecisionTrace.find({
    $or: [
      { roi24h: { $lte: -50 } },
      { finalOutcome: { $in: ['RUG', 'DEAD'] } }
    ]
  }).limit(1000).lean();

  console.log(`Found ${nonCollapsingTraces.length} non-collapsing traces and ${collapsingTraces.length} collapsing traces.`);

  // If DecisionTrace has data:
  if (nonCollapsingTraces.length > 0) {
    function getStats(list: any[], extractor: (x: any) => number) {
      const vals = list.map(extractor).filter(v => typeof v === 'number' && !isNaN(v));
      if (vals.length === 0) return { mean: 0, median: 0, min: 0, max: 0 };
      vals.sort((a, b) => a - b);
      const sum = vals.reduce((a, b) => a + b, 0);
      const mean = sum / vals.length;
      const median = vals[Math.floor(vals.length / 2)];
      return { mean: parseFloat(mean.toFixed(2)), median: parseFloat(median.toFixed(2)), min: vals[0], max: vals[vals.length - 1] };
    }

    console.log('\n=== DECISION TRACE FEATURE COMPARISON ===');
    console.log('--- NON-COLLAPSING TOKENS ---');
    console.log('Age at Decision (s):', getStats(nonCollapsingTraces, t => (t.tokenAgeAtDecisionMs || 0) / 1000));
    console.log('Market Cap ($):     ', getStats(nonCollapsingTraces, t => t.marketcapAtDecision || 0));
    console.log('Liquidity ($):      ', getStats(nonCollapsingTraces, t => t.liquidityAtDecision || 0));
    console.log('Unique Buyers:      ', getStats(nonCollapsingTraces, t => t.uniqueBuyersAtDecision || 0));
    console.log('Rug Probability:    ', getStats(nonCollapsingTraces, t => t.rugProbability || 0));
    console.log('Time to Peak (min): ', getStats(nonCollapsingTraces, t => (t.timeToPeakMs || 0) / 60000));
    console.log('Max Observed ROI (%):', getStats(nonCollapsingTraces, t => t.maxObservedRoi24h || 0));

    console.log('\n--- COLLAPSING / RUG TOKENS ---');
    console.log('Age at Decision (s):', getStats(collapsingTraces, t => (t.tokenAgeAtDecisionMs || 0) / 1000));
    console.log('Market Cap ($):     ', getStats(collapsingTraces, t => t.marketcapAtDecision || 0));
    console.log('Liquidity ($):      ', getStats(collapsingTraces, t => t.liquidityAtDecision || 0));
    console.log('Unique Buyers:      ', getStats(collapsingTraces, t => t.uniqueBuyersAtDecision || 0));
    console.log('Rug Probability:    ', getStats(collapsingTraces, t => t.rugProbability || 0));
  }

  // 2. Query Tokens collection for tokens that survived / didn't collapse
  // Defined as: status in ['promising', 'high_conviction_candidate'] OR marketcap >= 15000 OR buyVelocity between 0.2 and 2.5
  const promisingTokens = await Token.find({
    status: { $in: ['promising', 'candidate'] },
    marketcap: { $gte: 10000 },
    riskScore: { $lte: 50 }
  }).sort({ marketcap: -1 }).limit(100).lean();

  const rugTokens = await Token.find({
    status: 'dead_early'
  }).limit(500).lean();

  console.log(`\n=== TOKEN COLLECTION ANALYSIS (${promisingTokens.length} High-MC/Low-Risk vs ${rugTokens.length} Dead-Early) ===`);
  
  function getTokenStats(list: any[]) {
    const ages = list.map(t => t.firstSeenAt ? (Date.now() - new Date(t.firstSeenAt).getTime()) / 60000 : 0);
    const mcs = list.map(t => t.marketcap || 0);
    const liqs = list.map(t => t.liquidity || 0);
    const vels = list.map(t => t.buyVelocity || 0);
    const holders = list.map(t => t.holders || 0);
    const risks = list.map(t => t.riskScore || 0);
    const alphas = list.map(t => t.alphaScore || 0);

    const avg = (arr: number[]) => arr.length ? arr.reduce((a,b)=>a+b,0)/arr.length : 0;
    return {
      avgAgeMin: avg(ages).toFixed(1),
      avgMc: avg(mcs).toFixed(0),
      avgLiq: avg(liqs).toFixed(0),
      avgVel: avg(vels).toFixed(2),
      avgHolders: avg(holders).toFixed(0),
      avgRisk: avg(risks).toFixed(1),
      avgAlpha: avg(alphas).toFixed(1),
    };
  }

  console.log('PROMISING / HIGH MC TOKENS STATS:', getTokenStats(promisingTokens));
  console.log('DEAD EARLY TOKENS STATS:       ', getTokenStats(rugTokens));

  // Risk Breakdown analysis
  let recycledCount = 0, fakeLiqCount = 0, bundledCount = 0;
  for (const t of rugTokens) {
    if (t.riskBreakdown?.recycledDeployer) recycledCount++;
    if (t.riskBreakdown?.fakeLiquidity) fakeLiqCount++;
    if (t.riskBreakdown?.bundledSupply) bundledCount++;
  }
  console.log(`\nDead Early Risk Reasons (out of ${rugTokens.length}): Recycled Deployer: ${recycledCount}, Fake Liq: ${fakeLiqCount}, Bundled Supply: ${bundledCount}`);

  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
