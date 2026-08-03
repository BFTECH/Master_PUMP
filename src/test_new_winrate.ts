import mongoose from 'mongoose';
import Alert from '/root/workspace/master_pump/src/models/Alert';
import DecisionTrace from '/root/workspace/master_pump/src/models/DecisionTrace';
import FeatureSnapshot from '/root/workspace/master_pump/src/models/FeatureSnapshot';
import { config } from '/root/workspace/master_pump/src/shared/config';

mongoose.connect(config.mongoUri).then(async () => {
  try {
    // Get all historical alerts with the base signature
    const alerts = await Alert.find({
      'scoreSnapshot.alphaScore': 62,
      'scoreSnapshot.riskScore': 38
    }).lean();

    let passedMoons = 0;
    let passedRugs = 0;

    for (const a of alerts) {
      const roi = Math.max(a.actualRoi || 0, a.peakRoi || 0);
      const isMoon = roi >= 10;
      
      const trace = await DecisionTrace.findOne({ token: a.tokenMint }).lean();
      const snap = await FeatureSnapshot.findOne({ mint: a.tokenMint }).sort({ timestamp: -1 }).lean();

      const liquidity = trace?.liquidityAtDecision || 0;
      const ageMs = trace?.tokenAgeAtDecisionMs || 999999;
      const entropy = snap?.features?.shannon_entropy || 0;

      // Apply the new STRICT filters
      if (ageMs <= 6000 && entropy > 1.0 && liquidity === 0) {
        if (isMoon) passedMoons++;
        else passedRugs++;
      }
    }

    const totalPassed = passedMoons + passedRugs;

    console.log(`--- NUEVA TASA DE ÉXITO SIMULADA ---`);
    console.log(`Señales totales gatilladas: ${totalPassed}`);
    console.log(`Moons Reales Atrapados: ${passedMoons}`);
    console.log(`Rugs que lograron burlar el filtro: ${passedRugs}`);
    if (passedMoons > 0) {
      console.log(`NUEVO RATIO: 1 verdadero moon por cada ${(totalPassed / passedMoons).toFixed(1)} señales.`);
    }

  } catch (err) {
    console.error(err);
  } finally {
    process.exit(0);
  }
});
