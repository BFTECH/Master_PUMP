import mongoose from 'mongoose';
import Token from '/root/workspace/master_pump/src/models/Token';
import Alert from '/root/workspace/master_pump/src/models/Alert';
import { config } from '/root/workspace/master_pump/src/shared/config';

mongoose.connect(config.mongoUri).then(async () => {
  try {
    const token = await Token.findOne({ symbol: 'REDAKT' }).lean();
    if (!token) {
      console.log('Token REDAKT no encontrado.');
      process.exit(0);
    }
    const alert = await Alert.findOne({ tokenMint: token.mint }).sort({ createdAt: -1 }).lean();
    console.log('Token:', token.symbol, token.mint);
    if (alert) {
      console.log('Alert:', JSON.stringify(alert, null, 2));
    } else {
      console.log('No alert found.');
    }
  } catch(e) {
    console.error(e);
  } finally {
    process.exit(0);
  }
});
