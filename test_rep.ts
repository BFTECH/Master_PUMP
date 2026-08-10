import mongoose from 'mongoose';
import { config } from './src/shared/config';
import WalletProfile from './src/models/WalletProfile';

async function run() {
  await mongoose.connect(config.mongoUri);
  const profiles = await WalletProfile.find({ qualityScore: { $gt: 0 } }).limit(20).lean();
  for (const profile of profiles) {
    let reputation = 'OBSERVED';
    const totalTrades = profile.historicalParticipations || profile.tokensBought || 0;
    const winRate = profile.winRate20pct || 0;
    const medianROI = profile.medianROI24h || 0;
    if (totalTrades >= config.minTradesForElite && winRate >= 0.75 && medianROI >= 1.00) reputation = 'ELITE';
    else if (totalTrades >= config.minTradesForTrusted && winRate >= 0.60 && medianROI >= 0.50) reputation = 'TRUSTED';
    else if (winRate >= 0.40 && totalTrades >= config.minTradesForWatch) reputation = 'WATCH';
    console.log(`Wallet: ${profile.wallet.slice(0,5)} | Trades: ${totalTrades} | WR: ${winRate} | ROI: ${medianROI} | REP: ${reputation}`);
  }
  process.exit(0);
}
run();
