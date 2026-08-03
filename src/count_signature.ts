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
    }).sort({ createdAt: -1 }).lean();

    console.log(`TOTAL TOKENS CON ESTA CONFIGURACIÓN EXACTA: ${alerts.length}`);
    
    console.log('\n--- Últimos 10 tokens detectados con esta configuración ---');
    const recent = alerts.slice(0, 10);
    for (const a of recent) {
       console.log(`Token Mint: ${a.tokenMint} | Fecha: ${new Date(a.createdAt).toISOString()}`);
    }
  } catch (err) {
    console.error(err);
  } finally {
    process.exit(0);
  }
});
