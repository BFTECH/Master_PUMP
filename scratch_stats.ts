import mongoose from 'mongoose';
import Token from './src/models/Token';
import Alert from './src/models/Alert';
import { config } from './src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const totalTokens = await Token.countDocuments();
  console.log(`Tokens detected: ${totalTokens}`);

  const tokensWithRisk = await Token.countDocuments({ riskScore: { $gt: 0 } });
  console.log(`Risk Scores > 0: ${tokensWithRisk}`);

  const tokensWithAlpha = await Token.countDocuments({ alphaScore: { $gt: 0 } });
  console.log(`Alpha Scores > 0: ${tokensWithAlpha}`);

  const zeroAlphaTokens = await Token.countDocuments({ alphaScore: 0 });
  console.log(`Alpha Scores == 0: ${zeroAlphaTokens}`);

  const totalAlerts = await Alert.countDocuments();
  console.log(`Alerts generated: ${totalAlerts}`);

  // Group Alpha Scores
  const alphaDistribution = await Token.aggregate([
    {
      $bucket: {
        groupBy: "$alphaScore",
        boundaries: [0, 1, 11, 21, 31, 41, 51, 61, 71, 81, 91, 101],
        default: "Other"
      }
    }
  ]);

  console.log('Alpha Score Distribution:');
  console.log(JSON.stringify(alphaDistribution, null, 2));

  // Get some trades count if possible. Metrics usually store buyCount
  const tokensWithMetrics = await Token.find({ "metrics.0": { $exists: true } }, { metrics: 1 }).limit(100);
  let totalTradesSample = 0;
  for (const t of tokensWithMetrics) {
    if (t.metrics && t.metrics.length > 0) {
      totalTradesSample += t.metrics[t.metrics.length - 1].buyCount || 0;
    }
  }
  console.log(`Sample of 100 tokens with metrics, total buyCount: ${totalTradesSample}`);

  process.exit(0);
}

run().catch(console.error);
