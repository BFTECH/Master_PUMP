import mongoose from 'mongoose';
import Alert from '/root/workspace/master_pump/src/models/Alert';
import { config } from '/root/workspace/master_pump/src/shared/config';

mongoose.connect(config.mongoUri).then(async () => {
  try {
    // Relaxed signature
    const alerts = await Alert.find({
      'scoreSnapshot.alphaScore': 62,
      'scoreSnapshot.riskScore': 38,
      'scoreSnapshot.buyVelocity': { $lte: 2 },
      'scoreSnapshot.smartMoneyCount': { $lte: 2 }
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

    console.log(`TOTAL TOKENS CON FIRMA RELAJADA (Velocity <= 2, SmartMoney <= 2): ${alerts.length}`);
    console.log(`VERDADEROS MOONS (+1000% ROI): ${realMoons}`);
    console.log(`RUGS/FRACASOS: ${rugPulls}`);
    if (realMoons > 0) {
      console.log(`RATIO: 1 verdadero moon por cada ${(alerts.length / realMoons).toFixed(1)} señales.`);
    }
  } catch (err) {
    console.error(err);
  } finally {
    process.exit(0);
  }
});
