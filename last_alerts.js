const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  
  const alertSchema = new mongoose.Schema({}, { strict: false });
  const Alert = mongoose.model('Alert', alertSchema, 'alerts');

  console.log("Fetching last 5 alerts...");
  const recentAlerts = await Alert.find({}).sort({ createdAt: -1 }).limit(5).lean();
  
  for (const alert of recentAlerts) {
    const t = await Token.findOne({ mint: alert.tokenMint }).lean();
    console.log(`\n========================================`);
    console.log(`ALERT: ${alert.alertType} @ ${alert.createdAt}`);
    console.log(`Score Snapshot:`, JSON.stringify(alert.scoreSnapshot));
    
    if (t) {
      console.log(`TOKEN: ${t.name} (${t.symbol}) - Mint: ${t.mint}`);
      console.log(`First Seen: ${t.firstSeenAt}`);
      console.log(`RiskBreakdown:`, JSON.stringify(t.riskBreakdown));
      console.log(`MarketCap: ${t.marketcap} | Liq: ${t.liquidity}`);
      console.log(`Alpha: ${t.alphaScore} | Risk: ${t.riskScore} | blockReason: ${t.blockReason}`);
    } else {
      console.log(`Token data not found for mint ${alert.tokenMint}`);
    }
  }

  process.exit(0);
}
run().catch(console.error);
