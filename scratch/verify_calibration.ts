import mongoose from 'mongoose';
import Alert from '../src/models/Alert';
import { config } from '../src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');

  // We want to calculate the win rate of alerts by alphaScore bins.
  // Bin ranges: [30, 40), [40, 50), [50, 60), [60, 70), [70, 100]
  // Win is classified as ROI > 0%. We will test both roi24h and actualRoi.
  const pipeline = [
    {
      $project: {
        alphaScore: '$scoreSnapshot.alphaScore',
        roi24h: '$roiSnapshots.roi24h',
        actualRoi: '$actualRoi'
      }
    },
    {
      $facet: {
        roi24h_bins: [
          { $match: { roi24h: { $ne: null } } },
          {
            $bucket: {
              groupBy: '$alphaScore',
              boundaries: [0, 30, 40, 50, 60, 70, 101],
              default: 'other',
              output: {
                count: { $sum: 1 },
                wins: { $sum: { $cond: [{ $gt: ['$roi24h', 0] }, 1, 0] } }
              }
            }
          }
        ],
        actualRoi_bins: [
          { $match: { actualRoi: { $ne: null } } },
          {
            $bucket: {
              groupBy: '$alphaScore',
              boundaries: [0, 30, 40, 50, 60, 70, 101],
              default: 'other',
              output: {
                count: { $sum: 1 },
                wins: { $sum: { $cond: [{ $gt: ['$actualRoi', 0] }, 1, 0] } }
              }
            }
          }
        ]
      }
    }
  ];

  const results = await Alert.aggregate(pipeline);
  const r = results[0];

  console.log('\n--- ALPHASCORE CALIBRATION FOR roi24h ---');
  for (const bin of r.roi24h_bins) {
    const winRate = bin.count > 0 ? (bin.wins / bin.count * 100).toFixed(2) : '0.00';
    console.log(`  Bin: ${bin._id} | Total: ${bin.count} | Wins: ${bin.wins} | Win Rate: ${winRate}%`);
  }

  console.log('\n--- ALPHASCORE CALIBRATION FOR actualRoi ---');
  for (const bin of r.actualRoi_bins) {
    const winRate = bin.count > 0 ? (bin.wins / bin.count * 100).toFixed(2) : '0.00';
    console.log(`  Bin: ${bin._id} | Total: ${bin.count} | Wins: ${bin.wins} | Win Rate: ${winRate}%`);
  }

  process.exit(0);
}

run().catch(console.error);
