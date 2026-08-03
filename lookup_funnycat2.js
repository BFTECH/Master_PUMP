const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  
  const alertSchema = new mongoose.Schema({}, { strict: false });
  const Alert = mongoose.model('Alert', alertSchema, 'alerts');

  console.log("Fetching last 15 alerts...");
  const recentAlerts = await Alert.find({}).sort({ createdAt: -1 }).limit(15).lean();
  
  for (const alert of recentAlerts) {
    const t = await Token.findOne({ mint: alert.tokenMint }).lean();
    if (t && (t.name.toLowerCase().includes('funny') || t.symbol.toLowerCase().includes('funny'))) {
      console.log(`\n========================================`);
      console.log(`ALERT: ${alert.alertType} @ ${alert.createdAt}`);
      console.log(`TOKEN: ${t.name} (${t.symbol}) - Mint: ${t.mint}`);
      console.log(`First Seen: ${t.firstSeenAt}`);
      console.log(`RiskBreakdown:`, JSON.stringify(t.riskBreakdown));
      
      const Trade = mongoose.model('Trade', new mongoose.Schema({}, { strict: false }), 'trades');
      const tradeCount = await Trade.countDocuments({ mint: t.mint });
      console.log(`Trade Count in DB: ${tradeCount}`);

      const allTrades = await Trade.find({ mint: t.mint }).sort({ timestamp: 1 }).limit(10).lean();
      console.log(`\nFirst 10 Trades:`);
      let idx = 0;
      for (const trade of allTrades) {
        console.log(`[${idx++}] ${trade.timestamp.toISOString()} | ${trade.side} | Amount: ${trade.amountToken} | Wallet: ${trade.wallet}`);
      }
    }
  }

  process.exit(0);
}
run().catch(console.error);
