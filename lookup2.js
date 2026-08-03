const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  
  const alertSchema = new mongoose.Schema({}, { strict: false });
  const Alert = mongoose.model('Alert', alertSchema, 'alerts');

  const tradeSchema = new mongoose.Schema({}, { strict: false });
  const Trade = mongoose.model('Trade', tradeSchema, 'trades');

  for (const sym of ['HAWXBUL', 'cashcat']) {
    console.log(`\n================================`);
    console.log(`Searching for ${sym}...`);
    // Some symbols might have spaces or exact casing issues, so use regex
    const tokens = await Token.find({ symbol: { $regex: new RegExp(sym, 'i') } }).lean();
    
    if (tokens.length === 0) {
      console.log(`NOT FOUND: ${sym}`);
      continue;
    }
    
    for (const t of tokens) {
      console.log(`\nFOUND ${sym} (${t.mint})`);
      console.log(`First Seen: ${t.firstSeenAt}`);
      console.log(`RiskBreakdown:`, JSON.stringify(t.riskBreakdown));
      console.log(`MarketCap: ${t.marketcap} | Liq: ${t.liquidity}`);
      
      const alert = await Alert.findOne({ tokenMint: t.mint }).lean();
      if (alert) {
        console.log(`ALERT TIME: ${alert.createdAt}`);
        console.log(`Score Snapshot:`, JSON.stringify(alert.scoreSnapshot));
      } else {
        console.log(`NO ALERT FOUND IN DB FOR THIS MINT`);
      }

      const tradeCount = await Trade.countDocuments({ mint: t.mint });
      console.log(`Trade Count in DB for this mint: ${tradeCount}`);
      
      // Let's get the earliest trade to see who bought
      const firstTrade = await Trade.findOne({ mint: t.mint }).sort({ timestamp: 1 }).lean();
      if (firstTrade) {
        console.log(`First Trade: ${firstTrade.side} ${firstTrade.amountSol} SOL by ${firstTrade.wallet} at ${firstTrade.timestamp}`);
      }
    }
  }
  process.exit(0);
}
run().catch(console.error);
