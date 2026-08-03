import mongoose from 'mongoose';
import Alert from '/root/workspace/master_pump/src/models/Alert';
import DecisionTrace from '/root/workspace/master_pump/src/models/DecisionTrace';
import FeatureSnapshot from '/root/workspace/master_pump/src/models/FeatureSnapshot';
import { config } from '/root/workspace/master_pump/src/shared/config';

mongoose.connect(config.mongoUri).then(async () => {
  try {
    const alerts = await Alert.find({
      'scoreSnapshot.alphaScore': 62,
      'scoreSnapshot.riskScore': 38
    }).lean();

    let moons = [];
    let rugs = [];

    for (const a of alerts) {
      const roi = Math.max(a.actualRoi || 0, a.peakRoi || 0);
      if (roi >= 10) moons.push(a);
      else if (roi <= 0) rugs.push(a); // Only consider absolute failures for contrast
    }

    // Limit rugs to 500 to keep memory/speed reasonable
    rugs = rugs.slice(0, 500);

    console.log(`Analyzing ${moons.length} Moons vs ${rugs.length} Rugs...`);

    const getMetrics = async (group: any[]) => {
      let mcap = 0, vel = 0, sm = 0, liq = 0, age = 0, overlap = 0;
      let mScore = 0, entropy = 0, retention = 0;
      let validTraces = 0, validSnaps = 0;

      for (const a of group) {
        mcap += a.marketcapAtAlert || 0;
        vel += a.scoreSnapshot?.buyVelocity || 0;
        sm += a.scoreSnapshot?.smartMoneyCount || 0;
        mScore += a.scoreSnapshot?.marketScore || 0;

        const trace = await DecisionTrace.findOne({ token: a.tokenMint }).lean();
        if (trace) {
          validTraces++;
          liq += trace.liquidityAtDecision || 0;
          age += trace.tokenAgeAtDecisionMs || 0;
          overlap += trace.walletOverlap || 0;
        }

        const snap = await FeatureSnapshot.findOne({ mint: a.tokenMint }).sort({ timestamp: -1 }).lean();
        if (snap && snap.features) {
          validSnaps++;
          entropy += snap.features.shannon_entropy || 0;
          retention += snap.features.retention || 0;
        }
      }

      return {
        mcap: mcap / group.length,
        vel: vel / group.length,
        sm: sm / group.length,
        mScore: mScore / group.length,
        liq: validTraces > 0 ? liq / validTraces : 0,
        age: validTraces > 0 ? age / validTraces : 0,
        overlap: validTraces > 0 ? overlap / validTraces : 0,
        entropy: validSnaps > 0 ? entropy / validSnaps : 0,
        retention: validSnaps > 0 ? retention / validSnaps : 0,
      };
    };

    const moonMetrics = await getMetrics(moons);
    const rugMetrics = await getMetrics(rugs);

    console.log('\n--- COMPARISON (MOON vs RUG) ---');
    console.log(`Marketcap: $${moonMetrics.mcap.toFixed(0)} vs $${rugMetrics.mcap.toFixed(0)}`);
    console.log(`Velocity: ${moonMetrics.vel.toFixed(2)} vs ${rugMetrics.vel.toFixed(2)}`);
    console.log(`Smart Money: ${moonMetrics.sm.toFixed(2)} vs ${rugMetrics.sm.toFixed(2)}`);
    console.log(`Market Score: ${moonMetrics.mScore.toFixed(2)} vs ${rugMetrics.mScore.toFixed(2)}`);
    console.log(`Liquidity: $${moonMetrics.liq.toFixed(0)} vs $${rugMetrics.liq.toFixed(0)}`);
    console.log(`Token Age (ms): ${moonMetrics.age.toFixed(0)} vs ${rugMetrics.age.toFixed(0)}`);
    console.log(`Wallet Overlap: ${moonMetrics.overlap.toFixed(2)} vs ${rugMetrics.overlap.toFixed(2)}`);
    console.log(`Shannon Entropy: ${moonMetrics.entropy.toFixed(3)} vs ${rugMetrics.entropy.toFixed(3)}`);
    console.log(`Retention: ${moonMetrics.retention.toFixed(3)} vs ${rugMetrics.retention.toFixed(3)}`);

  } catch (err) {
    console.error(err);
  } finally {
    process.exit(0);
  }
});
