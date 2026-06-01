import mongoose from 'mongoose';
import Alert from '../src/models/Alert';
import Token from '../src/models/Token';

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  // Find alerts from the last 7 days that have roiSnapshots
  const alerts = await Alert.find({
    createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }
  }).lean();

  console.log(`Found ${alerts.length} total alerts in the last 7 days.`);

  let zeroRoiCount = 0;
  let nonZeroRoiCount = 0;
  let tokenMissingCount = 0;
  let tokenFoundCount = 0;

  for (const alert of alerts) {
    const token = await Token.findOne({ mint: alert.tokenMint }).lean();
    if (token) {
      tokenFoundCount++;
    } else {
      tokenMissingCount++;
    }

    const roi1h = alert.roiSnapshots?.roi1h;
    if (roi1h === 0) {
      zeroRoiCount++;
    } else if (roi1h !== undefined && roi1h !== null) {
      nonZeroRoiCount++;
    }
  }

  console.log(`Tokens found: ${tokenFoundCount}`);
  console.log(`Tokens missing: ${tokenMissingCount}`);
  console.log(`Alerts with roi1h === 0: ${zeroRoiCount}`);
  console.log(`Alerts with roi1h != 0 (and not null): ${nonZeroRoiCount}`);

  // Let's look at a few examples where roi1h is exactly 0
  const zeroExamples = alerts.filter(a => a.roiSnapshots?.roi1h === 0).slice(0, 5);
  console.log('\n--- Examples of Alerts with roi1h = 0 ---');
  for (const ex of zeroExamples) {
    const token = await Token.findOne({ mint: ex.tokenMint }).lean();
    console.log(`Mint: ${ex.tokenMint}`);
    console.log(`marketcapAtAlert: ${ex.marketcapAtAlert}`);
    console.log(`roiSnapshots:`, ex.roiSnapshots);
    console.log(`Token in DB:`, token ? { symbol: token.symbol, marketcap: token.marketcap, status: token.status } : 'NOT FOUND');
  }

  process.exit(0);
}

run().catch(console.error);
