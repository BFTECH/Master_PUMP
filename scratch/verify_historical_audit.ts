import mongoose from 'mongoose';
import Alert from '../src/models/Alert';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  // Let's load all alerts sorted by createdAt
  const alerts = await Alert.find({}).sort({ createdAt: 1 }).lean();
  console.log(`Total alerts in database: ${alerts.length}`);

  if (alerts.length < 1145) {
    console.log("Not enough alerts in the database to reconstruct 1145.");
    process.exit(1);
  }

  console.log('\n--- SCANNING INDICES AROUND 1145 ---');
  for (let idx = 1120; idx <= Math.min(1180, alerts.length); idx++) {
    const snapshot = alerts.slice(0, idx);
    const auditTime = snapshot[idx - 1].createdAt;

    // How many alerts are resolved?
    const resolvedAlerts = snapshot.filter(a => {
      const timeDiffMs = auditTime.getTime() - a.createdAt.getTime();
      const hasRoi = a.roiSnapshots?.roi24h !== undefined;
      return timeDiffMs >= 24 * 60 * 60 * 1000 && hasRoi;
    });

    const resolved = resolvedAlerts.length;
    const pending = idx - resolved;

    console.log(`Index: ${idx} | Resolved: ${resolved} | Pending: ${pending} | Audit Time: ${auditTime.toISOString()}`);
  }

  process.exit(0);
}

run().catch(console.error);
