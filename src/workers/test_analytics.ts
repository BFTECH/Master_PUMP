import { connectDB } from '../utils/db';
import DecisionTrace, { TokenOutcome, RejectReason } from '../models/DecisionTrace';
import { analyticsCron } from './AnalyticsCron';
import mongoose from 'mongoose';

async function run() {
  console.log('=== STARTING QUANT ANALYTICS TEST ===');

  // Ensure environment variable is set or fallback
  process.env.MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
  await connectDB();

  console.log('Clearing old test traces...');
  // We clean up only traces with token starting with 'test_mint_' to avoid erasing real data
  await DecisionTrace.deleteMany({ token: /^test_mint_/ });

  console.log('Generating dummy trace data for testing...');
  const mockTraces: any[] = [];
  const now = Date.now();
  const oneDay = 24 * 60 * 60 * 1000;

  // Create 30 traces
  for (let i = 0; i < 30; i++) {
    const score = 10 + i * 3; // scores from 10 to 100
    // ROI ranges from -95% to +500%
    let roi = -90 + i * 20; 
    if (i % 5 === 0) roi = -95; // some rugs
    if (i === 29) roi = 500; // one moonshot
    if (i === 28) roi = 350; // another moonshot

    const timestamp = new Date(now - (i % 5) * oneDay - 12 * 60 * 60 * 1000); // spread across last 5 days
    const regime = i % 4 === 0 ? 'BULL' : (i % 4 === 1 ? 'NORMAL' : (i % 4 === 2 ? 'CHOP' : 'MANIPULATION'));

    // Reject reasons
    const rejectReasons: RejectReason[] = [];
    if (score < 40) rejectReasons.push(RejectReason.LOW_ALPHA);
    if (i % 3 === 0) rejectReasons.push(RejectReason.RUG_RISK);

    // Terminal outcome classification
    let outcome = TokenOutcome.UNKNOWN;
    if (roi <= -90) outcome = TokenOutcome.RUG;
    else if (roi <= -80) outcome = TokenOutcome.DEAD;
    else if (roi >= 300) outcome = TokenOutcome.MOONSHOT;
    else if (roi >= 100) outcome = TokenOutcome.WINNER;
    else if (roi >= 20) outcome = TokenOutcome.SURVIVED;

    // features
    const walletScore = Math.min(1.0, 0.1 + i * 0.03);
    const qualityScore = Math.min(1.0, 0.2 + i * 0.025);
    const momentumScore = Math.min(1.0, 0.15 + i * 0.027);
    const socialScore = Math.min(1.0, 0.05 + i * 0.032);
    const liquidityScore = Math.min(1.0, 0.3 + i * 0.02);
    const distributionScore = Math.min(1.0, 0.1 + i * 0.03);
    const marketCapScore = Math.min(1.0, 0.2 + i * 0.02);

    const snapshot = {
      rawScore: score - 5,
      finalScore: score,
      timestamp,
      features: {
        walletScore,
        qualityScore,
        momentumScore,
        socialScore,
        liquidityScore,
        distributionScore,
        marketCapScore
      },
      gates: {
        momentumPassed: momentumScore >= 0.35,
        walletPassed: true,
        rugPassed: true,
        liquidityPassed: true
      },
      thresholds: {
        earlyThreshold: 30,
        hcThreshold: 50
      },
      regime,
      rejectReasons
    };

    const firstSignalGenerated = score >= 50 ? 'high' : (score >= 30 ? 'early' : 'none');
    const highestSignalReached = firstSignalGenerated;

    mockTraces.push({
      token: `test_mint_${i}_${Date.now()}`,
      timestamp,
      needsRoiResolution: false,
      roi24h: roi,
      first: snapshot,
      best: snapshot,
      last: snapshot,
      firstSignalGenerated,
      highestSignalReached,
      timeToFirstAlertMs: score >= 30 ? 120000 : undefined,
      timeToHighConvictionMs: score >= 50 ? 240000 : undefined,
      finalOutcome: outcome,
      maxObservedRoi24h: roi + 10,
      maxObservedMc: 10000 + i * 15000,
      timeToPeakMs: 360000,
      marketcapAtDecision: 10000 + i * 5000,
      tokenAgeAtDecisionMs: i * 60 * 1000,
      liquidityAtDecision: 5000 + i * 3000,
      uniqueBuyersAtDecision: 10 + i * 4,
      crossTokenCorrelation: i % 2 === 0 ? 0.35 : 0.65,
      lateFpr: 15 + (i % 3) * 10,
      walletOverlap: 0.1 + (i % 4) * 0.05,
      marketMomentum: 0.2 + (i % 5) * 0.1,
      riskGamma: 2.0,
      rugProbability: 100 - score,
      riskTier: score > 60 ? 'LOW' : (score > 30 ? 'MEDIUM' : 'HIGH'),
      analysisLatencyMs: 45,
      ageAtBestScoreMs: 120000
    });
  }

  console.log(`Inserting ${mockTraces.length} mock traces...`);
  await DecisionTrace.insertMany(mockTraces);
  console.log('Mock traces inserted.');

  console.log('Generating the Quant Analytics report...');
  const report = await analyticsCron.generateReport();
  console.log('\n=== GENERATED REPORT PREVIEW ===\n');
  console.log(report.slice(0, 1500) + '\n... [TRUNCATED] ...\n');

  console.log('Cleaning up mock test traces...');
  await DecisionTrace.deleteMany({ token: /^test_mint_/ });

  await mongoose.disconnect();
  console.log('=== TEST COMPLETED SUCCESSFULLY ===');
}

run().catch(err => {
  console.error('Test run failed:', err);
  process.exit(1);
});
