import mongoose from 'mongoose';
import Alert from '../src/models/Alert';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const cutoff = new Date('2026-07-14T00:00:00Z');
  console.log(`Using cutoff date: ${cutoff.toISOString()}`);

  async function testFilter(name: string, filter: Record<string, any>) {
    const fullFilter = { ...filter, createdAt: { $lt: cutoff } };
    const stats = await Alert.aggregate([
      { $match: fullFilter },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          shadowTrue: { $sum: { $cond: [{ $eq: ['$isShadow', true] }, 1, 0] }, },
          shadowFalse: { $sum: { $cond: [{ $eq: ['$isShadow', false] }, 1, 0] }, },
          sentTrue: { $sum: { $cond: [{ $eq: ['$telegramSent', true] }, 1, 0] } },
          sentFalse: { $sum: { $cond: [{ $eq: ['$telegramSent', false] }, 1, 0] } },
          
          roi1h_resolved: { $sum: { $cond: [{ $ne: [{ $type: '$roiSnapshots.roi1h' }, 'missing'] }, 1, 0] } },
          roi24h_resolved: { $sum: { $cond: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, 1, 0] } },
          actualRoi_resolved: { $sum: { $cond: [{ $ne: [{ $type: '$actualRoi' }, 'missing'] }, 1, 0] } },

          // roi24h details
          roi24h_rug: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, { $lt: ['$roiSnapshots.roi24h', -80] }] }, 1, 0] } },
          roi24h_dump: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, { $gte: ['$roiSnapshots.roi24h', -80] }, { $lt: ['$roiSnapshots.roi24h', -40] }] }, 1, 0] } },
          roi24h_basura: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, { $gte: ['$roiSnapshots.roi24h', -40] }, { $lt: ['$roiSnapshots.roi24h', 20] }] }, 1, 0] } },
          roi24h_normal: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, { $gte: ['$roiSnapshots.roi24h', 20] }, { $lt: ['$roiSnapshots.roi24h', 100] }] }, 1, 0] } },
          roi24h_buena: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, { $gte: ['$roiSnapshots.roi24h', 100] }, { $lt: ['$roiSnapshots.roi24h', 300] }] }, 1, 0] } },
          roi24h_excelente: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, { $gte: ['$roiSnapshots.roi24h', 300] }, { $lt: ['$roiSnapshots.roi24h', 1000] }] }, 1, 0] } },
          roi24h_moon: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, { $gte: ['$roiSnapshots.roi24h', 1000] }] }, 1, 0] } },
          roi24h_win: { $sum: { $cond: [{ $and: [{ $ne: [{ $type: '$roiSnapshots.roi24h' }, 'missing'] }, { $gt: ['$roiSnapshots.roi24h', 0] }] }, 1, 0] } },

          // actualRoi details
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
    ]);

    if (stats.length === 0) {
      console.log(`Filter [${name}]: No results.`);
      return;
    }

    const s = stats[0];
    console.log(`\nFilter: ${name}`);
    console.log(`  Total: ${s.total}`);
    console.log(`  isShadow=true: ${s.shadowTrue} | isShadow=false: ${s.shadowFalse}`);
    console.log(`  telegramSent=true: ${s.sentTrue} | telegramSent=false: ${s.sentFalse}`);
    console.log(`  roi1h_resolved: ${s.roi1h_resolved}`);
    console.log(`  roi24h_resolved: ${s.roi24h_resolved} (Pending: ${s.total - s.roi24h_resolved})`);
    console.log(`  actualRoi_resolved: ${s.actualRoi_resolved} (Pending: ${s.total - s.actualRoi_resolved})`);
    
    console.log(`  roi24h Classification:`);
    console.log(`    💀 RUG: ${s.roi24h_rug} | 📉 DUMP: ${s.roi24h_dump} | 🗑️ BASURA: ${s.roi24h_basura}`);
    console.log(`    📊 NORMAL: ${s.roi24h_normal} | ✅ BUENA: ${s.roi24h_buena} | 🚀 EXCELENTE: ${s.roi24h_excelente} | 🌙 MOON: ${s.roi24h_moon}`);
    console.log(`    Win Rate (ROI > 0%): ${s.roi24h_win}/${s.roi24h_resolved} = ${(s.roi24h_win/s.roi24h_resolved*100).toFixed(2)}%`);

    console.log(`  actualRoi Classification:`);
    console.log(`    💀 RUG: ${s.actualRoi_rug} | 📉 DUMP: ${s.actualRoi_dump} | 🗑️ BASURA: ${s.actualRoi_basura}`);
    console.log(`    📊 NORMAL: ${s.actualRoi_normal} | ✅ BUENA: ${s.actualRoi_buena} | 🚀 EXCELENTE: ${s.actualRoi_excelente} | 🌙 MOON: ${s.actualRoi_moon}`);
    console.log(`    Win Rate (ROI > 0%): ${s.actualRoi_win}/${s.actualRoi_resolved} = ${(s.actualRoi_win/s.actualRoi_resolved*100).toFixed(2)}%`);
  }

  // Let's test combinations
  await testFilter("All alerts (any version)", {});
  await testFilter("engineVersion = shadow_v2", { engineVersion: 'shadow_v2' });
  await testFilter("engineName = shadow_v2", { engineName: 'shadow_v2' });
  await testFilter("engineVersion or engineName = shadow_v2", {
    $or: [
      { engineVersion: 'shadow_v2' },
      { engineName: 'shadow_v2' }
    ]
  });

  // Let's test if there is a different filter, like combining all configurations A, B, C, D, C1, C2
  await testFilter("shadowConfiguration is set", { shadowConfiguration: { $in: ['A', 'B', 'C', 'C1', 'C2', 'D'] } });

  process.exit(0);
}

run().catch(console.error);
