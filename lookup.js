const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  
  const alertSchema = new mongoose.Schema({}, { strict: false });
  const Alert = mongoose.model('Alert', alertSchema, 'alerts');

  for (const sym of ['PNUTDADTST', 'KIMCHI']) {
    console.log(`\nSearching for ${sym}...`);
    const t = await Token.findOne({ symbol: sym }).lean();
    if (!t) {
      console.log(`NOT FOUND: ${sym}`);
      continue;
    }
    console.log(`FOUND ${sym} (${t.mint})`);
    console.log(`Age check: ${t.firstSeenAt}`);
    console.log(`RiskBreakdown:`, JSON.stringify(t.riskBreakdown));
    console.log(`Score: alpha=${t.alphaScore}, blockReason=${t.blockReason}`);
    
    const alert = await Alert.findOne({ tokenMint: t.mint }).lean();
    if (alert) {
      console.log(`ALERT:`, JSON.stringify(alert.scoreSnapshot));
    }
  }
  process.exit(0);
}
run().catch(console.error);
