import mongoose from 'mongoose';
import Alert from '../src/models/Alert';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  // Let's check the distinct values and distributions
  const allAlerts = await Alert.find({}).lean();
  console.log(`Total Alerts in entire DB: ${allAlerts.length}`);

  const engineVersions = await Alert.aggregate([
    { $group: { _id: '$engineVersion', count: { $sum: 1 } } }
  ]);
  console.log('\n--- Engine Versions ---');
  console.log(JSON.stringify(engineVersions, null, 2));

  const engineNames = await Alert.aggregate([
    { $group: { _id: '$engineName', count: { $sum: 1 } } }
  ]);
  console.log('\n--- Engine Names ---');
  console.log(JSON.stringify(engineNames, null, 2));

  const alertTypes = await Alert.aggregate([
    { $group: { _id: '$alertType', count: { $sum: 1 } } }
  ]);
  console.log('\n--- Alert Types ---');
  console.log(JSON.stringify(alertTypes, null, 2));

  const shadowCounts = await Alert.aggregate([
    { $group: { _id: '$isShadow', count: { $sum: 1 } } }
  ]);
  console.log('\n--- isShadow Counts ---');
  console.log(JSON.stringify(shadowCounts, null, 2));

  const shadowV2Alerts = allAlerts.filter(a => a.engineVersion === 'shadow_v2' || a.engineName === 'shadow_v2');
  console.log(`\nFiltered shadow_v2 alerts: ${shadowV2Alerts.length}`);

  // Let's count alerts with roi1h or roi24h or actualRoi
  const withRoi1h = shadowV2Alerts.filter(a => a.roiSnapshots?.roi1h !== undefined);
  const withRoi24h = shadowV2Alerts.filter(a => a.roiSnapshots?.roi24h !== undefined);
  const withActualRoi = shadowV2Alerts.filter(a => a.actualRoi !== undefined);

  console.log(`Shadow_v2 with roi1h: ${withRoi1h.length}`);
  console.log(`Shadow_v2 with roi24h: ${withRoi24h.length}`);
  console.log(`Shadow_v2 with actualRoi: ${withActualRoi.length}`);

  // Let's see if we can query ALL alerts with resolved ROI
  const allWithRoi = allAlerts.filter(a => a.roiSnapshots?.roi1h !== undefined || a.roiSnapshots?.roi24h !== undefined || a.actualRoi !== undefined);
  console.log(`Total Alerts in DB with ANY ROI: ${allWithRoi.length}`);

  // Let's print out if there are any specific configurations or if the counts match the audit's 708 and 1145.
  // The audit has:
  // Total alerts shadow_v2: 1,145
  // Shadow (no enviadas): 899
  // Enviadas a Telegram: 245
  // Con ROI resuelto: 708
  // Sin ROI (pendientes): 437
  // Notice that 708 + 437 = 1145. And 899 + 245 = 1144 (almost 1145).
  // Let's find out how the audit could define "shadow" versus "sent to telegram".
  // Maybe telegramSent === false is 899? And telegramSent === true is 245?
  // Let's check for shadow_v2 alerts:
  const sent = shadowV2Alerts.filter(a => a.telegramSent === true).length;
  const notSent = shadowV2Alerts.filter(a => a.telegramSent === false).length;
  console.log(`shadow_v2 telegramSent=true: ${sent}`);
  console.log(`shadow_v2 telegramSent=false: ${notSent}`);

  process.exit(0);
}

run().catch(console.error);
