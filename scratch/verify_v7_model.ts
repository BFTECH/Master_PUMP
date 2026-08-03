import mongoose from 'mongoose';
import { connectDB } from '../src/utils/db';
import Token from '../src/models/Token';
import WalletProfile from '../src/models/WalletProfile';
import Trade from '../src/models/Trade';
import { WalletQualityEngine } from '../src/engines/reputation/WalletQualityEngine';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';

async function main() {
  console.log('=== VERIFYING V7 MODEL WORKFLOW & METRICS ===');
  await connectDB();

  // 1. Check Wallet Profiles count and stats
  const profileCount = await WalletProfile.countDocuments();
  console.log(`\n1. Wallet Profiles Count: ${profileCount}`);
  
  if (profileCount > 0) {
    const stats = await WalletProfile.aggregate([
      {
        $group: {
          _id: null,
          avgQuality: { $avg: '$qualityScore' },
          avgConfidence: { $avg: '$qualityConfidence' },
          avgWinRate: { $avg: '$winRate20pct' },
          avgROI: { $avg: '$avgROI24h' },
          maxTokensBought: { $max: '$tokensBought' }
        }
      }
    ]);
    if (stats.length > 0) {
      console.log('Wallet Profile stats in DB:');
      console.log(`  Average Quality Score: ${stats[0].avgQuality.toFixed(4)}`);
      console.log(`  Average Confidence: ${stats[0].avgConfidence.toFixed(4)}`);
      console.log(`  Average Win Rate: ${stats[0].avgWinRate.toFixed(4)}`);
      console.log(`  Average ROI: ${stats[0].avgROI.toFixed(2)}%`);
      console.log(`  Max Tokens Bought by one wallet: ${stats[0].maxTokensBought}`);
    }

    // List top 5 wallets by quality score
    const topWallets = await WalletProfile.find()
      .sort({ qualityScore: -1 })
      .limit(5)
      .lean();
    console.log('\nTop 5 wallets by Quality Score:');
    topWallets.forEach(w => {
      console.log(`  Wallet: ${w.wallet} | Quality: ${w.qualityScore.toFixed(3)} | Confidence: ${w.qualityConfidence.toFixed(3)} | Bought: ${w.tokensBought} | RugRate: ${w.tokensBought > 0 ? (w.rugTokensBought / w.tokensBought).toFixed(2) : '0.00'} | ROI: ${w.medianROI24h}%`);
    });
  } else {
    console.log('No Wallet Profiles found in MongoDB.');
  }

  // 2. Query tokens with V7 fields populated
  const v7Tokens = await Token.find({
    $or: [
      { devTrustScore: { $exists: true, $gt: 0 } },
      { clusterTrustScore: { $exists: true, $ne: 0 } }
    ]
  }).sort({ lastUpdatedAt: -1 }).limit(10).lean();

  console.log(`\n2. Tokens with V7 fields populated: ${v7Tokens.length}`);
  if (v7Tokens.length > 0) {
    v7Tokens.forEach(t => {
      console.log(`  [${t.status}] ${t.symbol} (${t.mint.slice(0, 8)}) | DevTrust: ${(t.devTrustScore || 0).toFixed(3)} | ClusterTrust: ${(t.clusterTrustScore || 0).toFixed(3)} | FinalScore: ${t.layer3FinalScore} | EarlyChurn: ${(t.earlyChurn || 0).toFixed(3)}`);
    });
  } else {
    console.log('No tokens found with V7 fields populated yet.');
  }

  // 3. Simulate wallet cluster evaluation on a token with trades
  console.log('\n3. Simulating cluster reputation evaluation on a token with trades...');
  const topMintDoc = await Trade.aggregate([
    { $group: { _id: '$mint', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: 1 }
  ]);
  const targetMint = topMintDoc[0]?._id;

  if (targetMint) {
    const token = await Token.findOne({ mint: targetMint }).lean();
    console.log(`Selected Token: ${token ? token.symbol : 'Unknown'} (${targetMint})`);
    
    // Find unique buy wallets
    const uniqueBuyers = await Trade.distinct('wallet', { mint: targetMint, side: 'buy' });
    console.log(`Unique Buyers found in Trade collection: ${uniqueBuyers.length}`);
    
    // Find how many of these buyers have a profile
    const profiles = await WalletProfile.find({ wallet: { $in: uniqueBuyers } }).lean();
    console.log(`Profiled buyers in DB: ${profiles.length}`);
    
    if (uniqueBuyers.length > 0) {
      // Evaluate cluster
      const result = await WalletQualityEngine.evaluateCluster(uniqueBuyers);
      console.log('Cluster Evaluation Result:');
      console.log(`  Cluster Quality Score: ${result.clusterQualityScore.toFixed(4)}`);
      console.log(`  Cluster Toxicity Score: ${result.clusterToxicityScore.toFixed(4)}`);
      console.log(`  Median Wallet ROI: ${result.medianWalletROI.toFixed(2)}%`);
      console.log(`  Median Wallet Win Rate: ${result.medianWalletWR.toFixed(4)}`);
      console.log(`  Smart Money Density: ${(result.smartMoneyDensity * 100).toFixed(2)}%`);

      // Mapped Delta
      const clusterTrustScore = (1 / (1 + Math.exp(-(result.clusterQualityScore - 0.4) * 10)) - 0.5) * 30;
      let toxicityPenalty = 0;
      if (result.clusterToxicityScore > 0.45) {
        toxicityPenalty = (result.clusterToxicityScore - 0.45) * 50;
      }
      const walletQualityDelta = clusterTrustScore - toxicityPenalty;
      console.log(`  --> Sigmoid Cluster Trust Score (-15 to +15): ${clusterTrustScore.toFixed(2)}`);
      console.log(`  --> Toxicity Penalty: ${toxicityPenalty.toFixed(2)}`);
      console.log(`  --> Total Wallet Quality Delta (Impact on score 0-100): ${walletQualityDelta.toFixed(2)} points`);
    } else {
      console.log('No buyers found for this token in Trade collection.');
    }
  } else {
    console.log('No trades found in DB.');
  }

  // 4. Verify Developer Trust calculations
  console.log('\n4. Simulating Developer Trust calculation on recent token...');
  const recentToken = await Token.findOne({ creator: { $exists: true } }).sort({ firstSeenAt: -1 }).lean();
  if (recentToken && recentToken.creator) {
    const creator = recentToken.creator;
    console.log(`Creator: ${creator}`);

    // Calculate historical success
    let creatorHistoricalSuccess = 0.20;
    try {
      const creatorCreatedTokens = await Token.find({ creator }).lean();
      if (creatorCreatedTokens.length > 0) {
        const graduated = creatorCreatedTokens.filter(t => t.status === 'graduated').length;
        creatorHistoricalSuccess = graduated / creatorCreatedTokens.length;
        console.log(`  Creator created tokens: ${creatorCreatedTokens.length} (Graduated: ${graduated})`);
      } else {
        console.log('  Creator has no previously created tokens in DB.');
      }
    } catch (e: any) {
      console.log(`  Error querying creator tokens: ${e.message}`);
    }

    // Holding behavior placeholder simulation
    const isDevInstantDump = false;
    const devSoldPercent = 0.0;
    const creatorHoldingBehavior = isDevInstantDump ? 0.0 : Math.max(0, 1.0 - devSoldPercent);

    // Age
    let creatorWalletAge = 0.5;
    try {
      const earliestCreatorTrade = await Trade.findOne({ wallet: creator }).sort({ timestamp: 1 }).select('timestamp').lean();
      if (earliestCreatorTrade && earliestCreatorTrade.timestamp) {
        const ageDays = (Date.now() - earliestCreatorTrade.timestamp.getTime()) / (1000 * 60 * 60 * 24);
        creatorWalletAge = Math.min(1.0, ageDays / 30);
        console.log(`  Earliest trade found: ${earliestCreatorTrade.timestamp.toISOString()} (Age: ${ageDays.toFixed(2)} days)`);
      } else {
        console.log('  No historical trades found for creator wallet in DB.');
      }
    } catch (e: any) {
      console.log(`  Error querying creator age: ${e.message}`);
    }

    const devTrustScore = 0.50 * creatorHistoricalSuccess + 0.30 * creatorHoldingBehavior + 0.20 * creatorWalletAge;
    console.log(`Developer Trust Score Components:`);
    console.log(`  Creator Historical Success (Weight 0.50): ${creatorHistoricalSuccess.toFixed(3)}`);
    console.log(`  Creator Holding Behavior   (Weight 0.30): ${creatorHoldingBehavior.toFixed(3)}`);
    console.log(`  Creator Wallet Age         (Weight 0.20): ${creatorWalletAge.toFixed(3)}`);
    console.log(`  ==> Total Dev Trust Score: ${devTrustScore.toFixed(4)}`);
  }

  // 5. Check Queue metrics
  console.log('\n5. Checking Queue Metrics...');
  try {
    const connection = new IORedis(process.env.REDIS_URL || 'redis://127.0.0.1:6379');
    const queue = new Queue('pulse-wallet-profile-update', { connection: connection as any });
    const counts = await queue.getJobCounts();
    console.log('Queue jobs (pulse-wallet-profile-update):');
    console.log(`  Active: ${counts.active}`);
    console.log(`  Waiting: ${counts.waiting}`);
    console.log(`  Completed: ${counts.completed}`);
    console.log(`  Failed: ${counts.failed}`);
    console.log(`  Delayed: ${counts.delayed}`);
    await queue.close();
    await connection.quit();
  } catch (e: any) {
    console.log(`Could not check queue metrics: ${e.message}`);
  }

  mongoose.connection.close();
}

main().catch(console.error);
