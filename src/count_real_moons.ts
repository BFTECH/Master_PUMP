import mongoose from 'mongoose';
import Alert from '/root/workspace/master_pump/src/models/Alert';
import { config } from '/root/workspace/master_pump/src/shared/config';

mongoose.connect(config.mongoUri).then(async () => {
  try {
    const alerts = await Alert.find({
      'scoreSnapshot.alphaScore': 62,
      'scoreSnapshot.riskScore': 38,
      'scoreSnapshot.marketScore': 65,
      'scoreSnapshot.buyVelocity': 0,
      'scoreSnapshot.smartMoneyCount': 0
    }).lean();

    let realMoons = 0;
    let rugPulls = 0;
    
    for (const a of alerts) {
      const roi = Math.max(a.actualRoi || 0, a.peakRoi || 0);
      if (roi >= 10) { // +1000%
        realMoons++;
      } else {
        rugPulls++;
      }
    }

    console.log(`De los ${alerts.length} tokens con esta firma exacta:`);
    console.log(`VERDADEROS MOONS (+1000% ROI): ${realMoons}`);
    console.log(`RUGS/FRACASOS: ${rugPulls}`);
  } catch (err) {
    console.error(err);
  } finally {
    process.exit(0);
  }
});
