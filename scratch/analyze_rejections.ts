import mongoose from 'mongoose';
import Token from '../src/models/Token';
import { config } from '../src/shared/config';

async function main() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const now = new Date();
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Count tokens by status
  const statuses = await Token.aggregate([
    { $match: { firstSeenAt: { $gte: oneDayAgo } } },
    { $group: { _id: '$status', count: { $sum: 1 } } }
  ]);
  console.log('\n📊 STATUS DISTRIBUTION (Tokens created in last 24h):');
  statuses.forEach(s => {
    console.log(`  - ${s._id}: ${s.count}`);
  });

  // Query rejections in the last 24 hours
  const rejections = await Token.find({
    'lastRejection.timestamp': { $gte: oneDayAgo }
  })
    .sort({ 'lastRejection.timestamp': -1 })
    .limit(100)
    .lean();

  console.log(`\n🔍 FOUND ${rejections.length} RECENT REJECTIONS FOR ANALYSIS:`);
  
  // Aggregate rejection reasons
  const stageStats: Record<string, Record<string, number>> = {};
  rejections.forEach(tok => {
    const lr = tok.lastRejection;
    if (!lr) return;
    if (!stageStats[lr.stage]) stageStats[lr.stage] = {};
    stageStats[lr.stage][lr.primaryReason] = (stageStats[lr.stage][lr.primaryReason] || 0) + 1;
  });

  for (const stage of Object.keys(stageStats)) {
    console.log(`\n📍 Stage: ${stage}`);
    for (const reason of Object.keys(stageStats[stage])) {
      console.log(`  - Reason "${reason}": ${stageStats[stage][reason]} times`);
    }
  }

  // Print some examples of rejections with detailed scores
  console.log('\n📝 EXAMPLES OF REJECTED TOKENS (Latest 15):');
  rejections.slice(0, 15).forEach((tok, i) => {
    const lr = tok.lastRejection!;
    console.log(`${i+1}. ${tok.symbol} (${tok.mint.slice(0,8)}...)`);
    console.log(`   Stage: ${lr.stage} | Reason: ${lr.primaryReason} | Val: ${lr.value.toFixed(4)} | Thresh: ${lr.threshold.toFixed(4)} | Deficit: ${lr.deficit.toFixed(4)}`);
    console.log(`   L1 Momentum: ${tok.layer1MomentumScore?.toFixed(4)} | L2 Risk: ${tok.layer2RiskScore?.toFixed(4)} | L3 Final: ${tok.layer3FinalScore?.toFixed(4)} | AlphaScore: ${tok.alphaScore}`);
  });

  // Look at overall stats of Layer 1, 2, 3 scores for all tokens in the last 24h
  const tokens = await Token.find({
    firstSeenAt: { $gte: oneDayAgo },
    alphaScore: { $exists: true }
  }).lean();

  if (tokens.length > 0) {
    let sumL1 = 0, sumL2 = 0, sumL3 = 0, sumAlpha = 0;
    let validL1 = 0, validL2 = 0, validL3 = 0;
    
    tokens.forEach(t => {
      if (t.layer1MomentumScore !== undefined) { sumL1 += t.layer1MomentumScore; validL1++; }
      if (t.layer2RiskScore !== undefined) { sumL2 += t.layer2RiskScore; validL2++; }
      if (t.layer3FinalScore !== undefined) { sumL3 += t.layer3FinalScore; validL3++; }
      sumAlpha += t.alphaScore || 0;
    });

    console.log('\n📈 AVERAGE 3-LAYER SCORES (Last 24h tokens):');
    console.log(`  - Layer 1 (Momentum): ${(sumL1 / (validL1 || 1)).toFixed(4)} (n=${validL1})`);
    console.log(`  - Layer 2 (Risk Score): ${(sumL2 / (validL2 || 1)).toFixed(4)} (n=${validL2})`);
    console.log(`  - Layer 3 (Conviction): ${(sumL3 / (validL3 || 1)).toFixed(4)} (n=${validL3})`);
    console.log(`  - Stored AlphaScore: ${(sumAlpha / tokens.length).toFixed(2)} (n=${tokens.length})`);
  }

  process.exit(0);
}

main().catch(console.error);
