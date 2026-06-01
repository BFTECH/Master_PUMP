import mongoose from 'mongoose';
import { getSystemConfig } from './src/models/SystemConfig';
import { config } from './src/shared/config';

async function run() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB');
  const sysConfig = await getSystemConfig();
  
  sysConfig.minAlphaScoreForAlert = 40;
  sysConfig.riskGamma = 2.0;
  sysConfig.rugScoreHardKill = 90;

  // V3 parameters
  sysConfig.walletQualityHalfLifeMs = 3600000;
  sysConfig.liquidityHalfLifeMs = 900000;
  sysConfig.holderDistHalfLifeMs = 14400000;
  sysConfig.riskSigmoidSensitivity = 8;
  sysConfig.riskSigmoidCenter = 0.45;

  await sysConfig.save();
  console.log('Updated SystemConfig with V3 params:', sysConfig);
  process.exit(0);
}

run().catch(console.error);

