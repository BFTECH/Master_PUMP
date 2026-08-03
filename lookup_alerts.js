const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  
  const alertSchema = new mongoose.Schema({}, { strict: false });
  const Alert = mongoose.model('Alert', alertSchema, 'alerts');
  const Trade = mongoose.model('Trade', new mongoose.Schema({}, { strict: false }), 'trades');

  console.log("Fetching last 5 alerts...");
  const recentAlerts = await Alert.find({}).sort({ createdAt: -1 }).limit(5).lean();
  
  for (const alert of recentAlerts) {
    const t = await Token.findOne({ mint: alert.tokenMint }).lean();
    console.log(`\n========================================`);
    console.log(`ALERT: ${alert.alertType} @ ${alert.createdAt}`);
    console.log(`TOKEN: ${t ? t.name : 'Unknown'} - Mint: ${alert.tokenMint}`);
    const tradeCount = await Trade.countDocuments({ mint: alert.tokenMint });
    console.log(`Trade Count in DB: ${tradeCount}`);
  }

  process.exit(0);
}
run().catch(console.error);
