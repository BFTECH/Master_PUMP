import mongoose from 'mongoose';
import Alert from '../src/models/Alert';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  // Let's find all alerts sorted by createdAt
  const alerts = await Alert.find({}).sort({ createdAt: 1 }).lean();
  console.log(`Total alerts in database: ${alerts.length}`);

  // Let's find index where total alerts = 1145
  // If we take the first 1145 alerts, what is the timestamp of the 1145th alert?
  if (alerts.length < 1145) {
    console.log(`Error: Only ${alerts.length} alerts in DB, cannot find 1145th.`);
    // Let's look at what we have. Let's inspect the latest alerts.
    const latest = alerts[alerts.length - 1];
    console.log(`Latest alert in DB: ${latest.createdAt.toISOString()} | isShadow: ${latest.isShadow} | type: ${latest.alertType}`);
  } else {
    const alert1145 = alerts[1145 - 1];
    console.log(`1145th alert created at: ${alert1145.createdAt.toISOString()}`);
    
    // Let's take the snapshot of the first 1145 alerts and compute the stats
    const snapshot = alerts.slice(0, 1145);
    
    // Group by version
    const shadowV2Count = snapshot.filter(a => a.engineVersion === 'shadow_v2' || a.engineName === 'shadow_v2').length;
    console.log(`Out of first 1145 alerts, engineVersion/Name = shadow_v2 count: ${shadowV2Count}`);

    // Let's compute the stats for the first 1145 alerts of ANY version
    printSnapshotStats("First 1145 alerts (Any Version)", snapshot);

    // Let's also find if there is a subset of engineVersion === 'shadow_v2' that has exactly 1145 alerts.
    const shadowV2Alerts = alerts.filter(a => a.engineVersion === 'shadow_v2' || a.engineName === 'shadow_v2');
    console.log(`Total shadow_v2 alerts in DB: ${shadowV2Alerts.length}`);
    if (shadowV2Alerts.length >= 1145) {
      const sv2_1145 = shadowV2Alerts.slice(0, 1145);
      const lastSv2 = sv2_1145[1144];
      console.log(`1145th shadow_v2 alert created at: ${lastSv2.createdAt.toISOString()}`);
      printSnapshotStats("First 1145 alerts of shadow_v2", sv2_1145);
    } else {
      console.log(`Not enough shadow_v2 alerts to reach 1145. We have ${shadowV2Alerts.length}.`);
      printSnapshotStats("All shadow_v2 alerts", shadowV2Alerts);
    }
  }

  process.exit(0);
}

function printSnapshotStats(name: string, snapshot: any[]) {
  const total = snapshot.length;
  // Let's see how the audit defines shadow vs sent.
  // "Shadow (no enviadas) | 899"
  // "Enviadas a Telegram | 245"
  // Let's check isShadow, telegramSent, isShadow || !telegramSent, etc.
  const isShadowTrue = snapshot.filter(a => a.isShadow === true).length;
  const isShadowFalse = snapshot.filter(a => a.isShadow === false).length;
  const telegramSentTrue = snapshot.filter(a => a.telegramSent === true).length;
  const telegramSentFalse = snapshot.filter(a => a.telegramSent === false).length;

  console.log(`\n--- Stats for snapshot [${name}] ---`);
  console.log(`isShadow === true (Shadow): ${isShadowTrue}`);
  console.log(`isShadow === false (Telegram): ${isShadowFalse}`);
  console.log(`telegramSent === true (Sent): ${telegramSentTrue}`);
  console.log(`telegramSent === false (Not Sent): ${telegramSentFalse}`);

  // ROI resolutions
  const roiTypes = ['roi1h', 'roi24h', 'actualRoi'] as const;
  for (const rType of roiTypes) {
    const resolved = snapshot.filter(a => {
      if (rType === 'actualRoi') return a.actualRoi !== undefined;
      return a.roiSnapshots?.[rType] !== undefined;
    });

    const pending = total - resolved.length;

    let rug = 0; // < -80%
    let dump = 0; // -80% to -40%
    let basura = 0; // -40% to +20%
    let normal = 0; // +20% to +100%
    let buena = 0; // +100% to +300%
    let excelente = 0; // +300% to +1000%
    let moon = 0; // > +1000%
    let positiveRoiCount = 0;

    for (const a of resolved) {
      const roi = rType === 'actualRoi' ? a.actualRoi! : a.roiSnapshots?.[rType]!;
      if (roi < -80) rug++;
      else if (roi >= -80 && roi < -40) dump++;
      else if (roi >= -40 && roi < 20) basura++;
      else if (roi >= 20 && roi < 100) normal++;
      else if (roi >= 100 && roi < 300) buena++;
      else if (roi >= 300 && roi < 1000) excelente++;
      else if (roi >= 1000) moon++;

      if (roi > 0) positiveRoiCount++;
    }

    console.log(`  ROI type: ${rType}`);
    console.log(`    Resolved: ${resolved.length} | Pending: ${pending}`);
    console.log(`    💀 RUG (< -80%): ${rug}`);
    console.log(`    📉 DUMP (-80% to -40%): ${dump}`);
    console.log(`    🗑️ BASURA (-40% to +20%): ${basura}`);
    console.log(`    📊 NORMAL (+20% to +100%): ${normal}`);
    console.log(`    ✅ BUENA (+100% to +300%): ${buena}`);
    console.log(`    🚀 EXCELENTE (+300% to +1000%): ${excelente}`);
    console.log(`    🌙 MOON (> +1000%): ${moon}`);
    console.log(`    Win Rate (ROI > 0%): ${positiveRoiCount}/${resolved.length} = ${(positiveRoiCount/resolved.length*100).toFixed(2)}%`);
  }
}

run().catch(console.error);
