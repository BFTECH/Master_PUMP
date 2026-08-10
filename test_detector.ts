import mongoose from 'mongoose';
import { config } from './src/shared/config';
import { ConvergenceDetector } from './src/engines/smartMoney/ConvergenceDetector';

async function run() {
  await mongoose.connect(config.mongoUri);
  // Using Wallet: 95cS1UrM5TbvsT4pEvdN5UAz3s4XVNiuXXxRQTakf8f3
  await ConvergenceDetector.registerSmartMoneyBuy('Mint123', '95cS1UrM5TbvsT4pEvdN5UAz3s4XVNiuXXxRQTakf8f3', 100000);
  
  // Access private buffer using any for inspection
  const buffer = (ConvergenceDetector as any).buffer.get('Mint123');
  console.log("Buffer Item Unique Buyers:");
  for (const [wallet, info] of buffer.uniqueBuyers.entries()) {
    console.log(`- Wallet: ${wallet}`);
    console.log(`  Reputation: ${info.reputation}`);
    console.log(`  Quality: ${info.qualityScore}`);
    console.log(`  Confidence: ${info.confidence}`);
    console.log(`  Recency Weight: ${info.recencyWeight}`);
    console.log(`  Fomo Handle: ${info.fomoHandle || 'None'}`);
  }
  process.exit(0);
}
run();
