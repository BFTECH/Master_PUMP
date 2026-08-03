import mongoose from 'mongoose';
import Alert from '../src/models/Alert';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  // Let's get counts by shadowConfiguration using aggregation
  const configs = await Alert.aggregate([
    { $group: { _id: '$shadowConfiguration', count: { $sum: 1 } } }
  ]);
  console.log('Alerts grouped by shadowConfiguration:');
  console.log(JSON.stringify(configs, null, 2));

  // Let's get engine version counts
  const engineVersions = await Alert.aggregate([
    { $group: { _id: '$engineVersion', count: { $sum: 1 } } }
  ]);
  console.log('\nEngine Versions:');
  console.log(JSON.stringify(engineVersions, null, 2));

  // Let's run a single aggregate query to get the detailed stats of various subgroups.
  async function aggregateGroupStats(name: string, matchFilter: Record<string, any>) {
    console.log(`\n======================================================`);
    console.log(`AGGREGATED STATS FOR: ${name}`);
    console.log(`======================================================`);

    const pipeline = [
      { $match: matchFilter },
      {
        $project: {
          isShadow: 1,
          telegramSent: 1,
          roi1h: '$roiSnapshots.roi1h',
          roi24h: '$roiSnapshots.roi24h',
          actualRoi: '$actualRoi'
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          shadow: { $sum: { $cond: [{ $eq: ['$isShadow', true] }, 1, 0] } },
          sent: { $sum: { $cond: [{ $eq: ['$telegramSent', true] }, 1, 0] } },
          
          // ROI 1h ranges
          roi1h_resolved: { $sum: { $cond: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, 1, 0] } },
          roi1h_rug: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, { $lt: ['$roi1h', -80] }] }, 1, 0] } },
          roi1h_dump: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, { $gte: ['$roi1h', -80] }, { $lt: ['$roi1h', -40] }] }, 1, 0] } },
          roi1h_basura: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, { $gte: ['$roi1h', -40] }, { $lt: ['$roi1h', 20] }] }, 1, 0] } },
          roi1h_normal: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, { $gte: ['$roi1h', 20] }, { $lt: ['$roi1h', 100] }] }, 1, 0] } },
          roi1h_buena: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, { $gte: ['$roi1h', 100] }, { $lt: ['$roi1h', 300] }] }, 1, 0] } },
          roi1h_excelente: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, { $gte: ['$roi1h', 300] }, { $lt: ['$roi1h', 1000] }] }, 1, 0] } },
          roi1h_moon: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, { $gte: ['$roi1h', 1000] }] }, 1, 0] } },
          roi1h_win: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi1h' }, 'missing'] }, { $gt: ['$roi1h', 0] }] }, 1, 0] } },

          // ROI 24h ranges
          roi24h_resolved: { $sum: { $cond: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, 1, 0] } },
          roi24h_rug: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, { $lt: ['$roi24h', -80] }] }, 1, 0] } },
          roi24h_dump: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, { $gte: ['$roi24h', -80] }, { $lt: ['$roi24h', -40] }] }, 1, 0] } },
          roi24h_basura: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, { $gte: ['$roi24h', -40] }, { $lt: ['$roi24h', 20] }] }, 1, 0] } },
          roi24h_normal: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, { $gte: ['$roi24h', 20] }, { $lt: ['$roi24h', 100] }] }, 1, 0] } },
          roi24h_buena: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, { $gte: ['$roi24h', 100] }, { $lt: ['$roi24h', 300] }] }, 1, 0] } },
          roi24h_excelente: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, { $gte: ['$roi24h', 300] }, { $lt: ['$roi24h', 1000] }] }, 1, 0] } },
          roi24h_moon: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, { $gte: ['$roi24h', 1000] }] }, 1, 0] } },
          roi24h_win: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roi24h' }, 'missing'] }, { $gt: ['$roi24h', 0] }] }, 1, 0] } },

          // actualRoi ranges
          actualRoi_resolved: { $sum: { $cond: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, 1, 0] } },
          actualRoi_rug: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, { $lt: ['$actualRoi', -80] }] }, 1, 0] } },
          actualRoi_dump: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, { $gte: ['$actualRoi', -80] }, { $lt: ['$actualRoi', -40] }] }, 1, 0] } },
          actualRoi_basura: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, { $gte: ['$actualRoi', -40] }, { $lt: ['$actualRoi', 20] }] }, 1, 0] } },
          actualRoi_normal: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, { $gte: ['$actualRoi', 20] }, { $lt: ['$actualRoi', 100] }] }, 1, 0] } },
          actualRoi_buena: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, { $gte: ['$actualRoi', 100] }, { $lt: ['$actualRoi', 300] }] }, 1, 0] } },
          actualRoi_excelente: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, { $gte: ['$actualRoi', 300] }, { $lt: ['$actualRoi', 1000] }] }, 1, 0] } },
          actualRoi_moon: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, { $gte: ['$actualRoi', 1000] }] }, 1, 0] } },
          actualRoi_win: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, { $gt: ['$actualRoi', 0] }] }, 1, 0] } },
        }
      }
    ];

    const results = await Alert.aggregate(pipeline);
    if (results.length === 0) {
      console.log('No matching alerts found for this filter.');
      return;
    }

    const r = results[0];
    console.log(`Total: ${r.total} | isShadow: ${r.shadow} | telegramSent: ${r.sent}`);

    const roiTypes = ['roi1h', 'roi24h', 'actualRoi'] as const;
    for (const type of roiTypes) {
      const resolved = r[`${type}_resolved` as keyof typeof r] as number;
      if (resolved === 0) continue;

      const rug = r[`${type}_rug` as keyof typeof r] as number;
      const dump = r[`${type}_dump` as keyof typeof r] as number;
      const basura = r[`${type}_basura` as keyof typeof r] as number;
      const normal = r[`${type}_normal` as keyof typeof r] as number;
      const buena = r[`${type}_buena` as keyof typeof r] as number;
      const excelente = r[`${type}_excelente` as keyof typeof r] as number;
      const moon = r[`${type}_moon` as keyof typeof r] as number;
      const win = r[`${type}_win` as keyof typeof r] as number;

      console.log(`  ROI: ${type} (Resolved: ${resolved}, Pending: ${r.total - resolved})`);
      console.log(`    💀 RUG (< -80%): ${rug} (${(rug/resolved*100).toFixed(1)}%)`);
      console.log(`    📉 DUMP (-80% to -40%): ${dump} (${(dump/resolved*100).toFixed(1)}%)`);
      console.log(`    🗑️ BASURA (-40% to +20%): ${basura} (${(basura/resolved*100).toFixed(1)}%)`);
      console.log(`    📊 NORMAL (+20% to +100%): ${normal} (${(normal/resolved*100).toFixed(1)}%)`);
      console.log(`    ✅ BUENA (+100% to +300%): ${buena} (${(buena/resolved*100).toFixed(1)}%)`);
      console.log(`    🚀 EXCELENTE (+300% to +1000%): ${excelente} (${(excelente/resolved*100).toFixed(1)}%)`);
      console.log(`    🌙 MOON (> +1000%): ${moon} (${(moon/resolved*100).toFixed(1)}%)`);
      console.log(`    Win Rate (ROI > 0%): ${win}/${resolved} = ${(win/resolved*100).toFixed(2)}%`);
    }
  }

  // 1. Run for all engineVersion: shadow_v2 or engineName: shadow_v2
  await aggregateGroupStats("ENGINE = shadow_v2", {
    $or: [
      { engineVersion: 'shadow_v2' },
      { engineName: 'shadow_v2' }
    ]
  });

  // 2. Run for ALL alerts in the database
  await aggregateGroupStats("ALL ALERTS IN DB", {});

  // 3. Run for each shadowConfiguration if present in the configuration list
  const configsList = ['A', 'B', 'C', 'C1', 'C2', 'D'];
  for (const c of configsList) {
    const countDoc = await Alert.countDocuments({ shadowConfiguration: c });
    if (countDoc > 0) {
      await aggregateGroupStats(`shadowConfiguration = ${c}`, { shadowConfiguration: c });
    }
  }

  process.exit(0);
}

run().catch(console.error);
