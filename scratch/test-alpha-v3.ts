import mongoose from 'mongoose';
import Token from '../src/models/Token';
import Trade from '../src/models/Trade';
import Alert from '../src/models/Alert';
import { AlphaScoreEngine } from '../src/engines/alpha/AlphaScoreEngine';
import { getSystemConfig } from '../src/models/SystemConfig';

async function run() {
  console.log('Connecting to MongoDB...');
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  console.log('Connected.');

  const engine = new AlphaScoreEngine();
  const testMint = 'TestMint1111111111111111111111111111111111';

  // 1. Clean up previous test runs
  await Token.deleteOne({ mint: testMint });
  await Trade.deleteMany({ mint: testMint });
  await Alert.deleteMany({ tokenMint: testMint });

  // 2. Initialize SystemConfig V3 parameters in DB if they aren't there
  const sysConfig = await getSystemConfig();
  sysConfig.walletQualityHalfLifeMs = 3600000;
  sysConfig.liquidityHalfLifeMs = 900000;
  sysConfig.holderDistHalfLifeMs = 14400000;
  sysConfig.riskSigmoidSensitivity = 8;
  sysConfig.riskSigmoidCenter = 0.45;
  sysConfig.rugScoreHardKill = 90;
  await sysConfig.save();
  console.log('SystemConfig V3 settings applied.');

  // 3. Create a clean test token
  console.log('\n--- SCENARIO 1: SANO/PUMP NORMAL ---');
  const token = await Token.create({
    mint: testMint,
    name: 'Test Token V3',
    symbol: 'TV3',
    creator: 'TestCreatorWalletAddress111111111111111111',
    status: 'watching',
    source: 'pumpportal',
    buyVelocity: 15,
    momentum: 5,
    marketcap: 50000,
    liquidity: 10000,
    holders: 10,
    riskScore: 25, // 25% rug probability (low)
    firstSeenAt: new Date(Date.now() - 2 * 60 * 1000), // 2 minutes old
    lastUpdatedAt: new Date(),
    metrics: [
      {
        timestamp: new Date(Date.now() - 60 * 1000),
        marketcap: 48000,
        liquidity: 9500,
        holders: 8,
        buyCount: 10,
        sellCount: 2,
        volume: 5,
        alphaScore: 30,
        riskScore: 20
      }
    ]
  });

  // Calculate score for normal token
  let score = await engine.calculateScore(testMint);
  console.log(`\nScore calculated: ${score}`);

  const updatedToken = await Token.findOne({ mint: testMint });
  console.log('Updated Token values in DB:');
  console.log(`- Alpha Score: ${updatedToken?.alphaScore}`);
  console.log(`- Risk Velocity: ${updatedToken?.riskVelocity}`);
  console.log(`- Alpha Velocity: ${updatedToken?.alphaVelocity}`);
  console.log(`- Metrics length: ${updatedToken?.metrics.length}`);
  if (updatedToken?.metrics && updatedToken.metrics.length > 0) {
    const lastM = updatedToken.metrics[updatedToken.metrics.length - 1];
    console.log(`- Last Metric: alphaScore=${lastM.alphaScore}, riskScore=${lastM.riskScore}`);
  }

  // 4. Test Gating Capa 0
  console.log('\n--- SCENARIO 2: GATING CAPA 0 (RECYCLED_DEPLOYER) ---');
  if (updatedToken) {
    updatedToken.riskBreakdown = {
      recycledDeployer: 1.0, // High risk deployment recycle trigger
      bundledSupply: 0.2
    };
    await updatedToken.save();
  }

  score = await engine.calculateScore(testMint);
  console.log(`Score calculated: ${score}`);

  const gatedToken = await Token.findOne({ mint: testMint });
  console.log('Gated Token values in DB:');
  console.log(`- Alpha Score: ${gatedToken?.alphaScore}`);
  console.log(`- Block Reason: ${gatedToken?.blockReason}`);
  console.log(`- Block Severity: ${gatedToken?.blockSeverity}`);
  console.log(`- Block Snapshot keys:`, gatedToken?.blockSnapshot ? Object.keys(gatedToken.blockSnapshot) : 'none');

  // Clean up
  await Token.deleteOne({ mint: testMint });
  console.log('\nTest completed successfully. Cleaning up database and exiting.');
  process.exit(0);
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
