import mongoose from 'mongoose';
import DecisionTrace from '../src/models/DecisionTrace';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  const stats = await DecisionTrace.aggregate([
    {
      $match: {
        $or: [
          { alertId: { $ne: null } },
          { highestSignalReached: { $in: ['early', 'high'] } }
        ]
      }
    },
    {
      $project: {
        rugPassed: '$best.gates.rugPassed',
        walletPassed: '$best.gates.walletPassed',
        liquidityPassed: '$best.gates.liquidityPassed',
        momentumPassed: '$best.gates.momentumPassed',
        roi24h: '$roi24h',
        finalOutcome: '$finalOutcome'
      }
    },
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        rugPassedCount: { $sum: { $cond: ['$rugPassed', 1, 0] } },
        walletPassedCount: { $sum: { $cond: ['$walletPassed', 1, 0] } },
        liquidityPassedCount: { $sum: { $cond: ['$liquidityPassed', 1, 0] } },
        momentumPassedCount: { $sum: { $cond: ['$momentumPassed', 1, 0] } },

        // Rug counts (roi24h < -80 or finalOutcome === 'RUG')
        totalRugs: {
          $sum: {
            $cond: [{ $or: [{ $lt: ['$roi24h', -80] }, { $eq: ['$finalOutcome', 'RUG'] }] }, 1, 0]
          }
        },
        rugRugPassed: {
          $sum: {
            $cond: [
              { $and: [{ $or: [{ $lt: ['$roi24h', -80] }, { $eq: ['$finalOutcome', 'RUG'] }] }, '$rugPassed'] },
              1, 0
            ]
          }
        },
        rugWalletPassed: {
          $sum: {
            $cond: [
              { $and: [{ $or: [{ $lt: ['$roi24h', -80] }, { $eq: ['$finalOutcome', 'RUG'] }] }, '$walletPassed'] },
              1, 0
            ]
          }
        },
        rugLiquidityPassed: {
          $sum: {
            $cond: [
              { $and: [{ $or: [{ $lt: ['$roi24h', -80] }, { $eq: ['$finalOutcome', 'RUG'] }] }, '$liquidityPassed'] },
              1, 0
            ]
          }
        },
        rugMomentumPassed: {
          $sum: {
            $cond: [
              { $and: [{ $or: [{ $lt: ['$roi24h', -80] }, { $eq: ['$finalOutcome', 'RUG'] }] }, '$momentumPassed'] },
              1, 0
            ]
          }
        }
      }
    }
  ]);

  if (stats.length === 0) {
    console.log('No decision traces found.');
    process.exit(0);
  }

  const s = stats[0];
  console.log(`\n--- PIPELINE GATES VERIFICATION (ON ALERTS/SIGNALS ONLY) ---`);
  console.log(`Total Traces: ${s.total}`);
  console.log(`\nTasas Generales de Paso (Overall Pass Rates):`);
  console.log(`  rugPassed:        ${(s.rugPassedCount / s.total * 100).toFixed(1)}% (${s.rugPassedCount}/${s.total}) [Audit: 99.3%]`);
  console.log(`  walletPassed:     ${(s.walletPassedCount / s.total * 100).toFixed(1)}% (${s.walletPassedCount}/${s.total}) [Audit: 97.9%]`);
  console.log(`  liquidityPassed:  ${(s.liquidityPassedCount / s.total * 100).toFixed(1)}% (${s.liquidityPassedCount}/${s.total}) [Audit: 71.5%]`);
  console.log(`  momentumPassed:   ${(s.momentumPassedCount / s.total * 100).toFixed(1)}% (${s.momentumPassedCount}/${s.total}) [Audit: 27.5%]`);

  console.log(`\nTasas de Paso — Solo RUGS (ROI < -80% or Outcome=RUG) (n = ${s.totalRugs}):`);
  if (s.totalRugs > 0) {
    console.log(`  rugPassed:        ${(s.rugRugPassed / s.totalRugs * 100).toFixed(1)}% (${s.rugRugPassed}/${s.totalRugs}) [Audit: 98.6%]`);
    console.log(`  walletPassed:     ${(s.rugWalletPassed / s.totalRugs * 100).toFixed(1)}% (${s.rugWalletPassed}/${s.totalRugs}) [Audit: 93.1%]`);
    console.log(`  liquidityPassed:  ${(s.rugLiquidityPassed / s.totalRugs * 100).toFixed(1)}% (${s.rugLiquidityPassed}/${s.totalRugs}) [Audit: 45.8%]`);
    console.log(`  momentumPassed:   ${(s.rugMomentumPassed / s.totalRugs * 100).toFixed(1)}% (${s.rugMomentumPassed}/${s.totalRugs}) [Audit: 11.1%]`);
  } else {
    console.log('  No rug samples found.');
  }

  process.exit(0);
}

run().catch(console.error);
