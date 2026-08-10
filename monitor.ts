import mongoose from 'mongoose';
import { config } from './src/shared/config';
import SmartWallet from './src/models/SmartWallet';
import SmartWalletTrade from './src/models/SmartWalletTrade';
import Alert from './src/models/Alert';
import Token from './src/models/Token';

async function run() {
  await mongoose.connect(config.mongoUri);
  
  const swCount = await SmartWallet.countDocuments({ reputation: { $ne: "UNKNOWN" } });
  const swtCount = await SmartWalletTrade.countDocuments({});
  const alertCount = await Alert.countDocuments({});
  const tokenCount = await Token.countDocuments({});

  console.log("=== DB STATS ===");
  console.log(`Smart Wallets (Tracked): ${swCount}`);
  console.log(`Smart Wallet Trades (Observed): ${swtCount}`);
  console.log(`Alerts Generated: ${alertCount}`);
  console.log(`Tokens Analyzed: ${tokenCount}`);
  process.exit(0);
}
run().catch(console.error);
