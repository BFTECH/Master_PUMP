const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  
  const alertSchema = new mongoose.Schema({}, { strict: false });
  const Alert = mongoose.model('Alert', alertSchema, 'alerts');

  const tradeSchema = new mongoose.Schema({}, { strict: false });
  const Trade = mongoose.model('Trade', tradeSchema, 'trades');

  console.log(`\n================================`);
  console.log(`Searching for FUNNYCAT...`);
  const tokens = await Token.find({ symbol: { $regex: new RegExp('FUNNYCAT', 'i') } }).lean();
  
  if (tokens.length === 0) {
    console.log(`NOT FOUND: FUNNYCAT`);
    process.exit(0);
  }
  
  for (const t of tokens) {
    console.log(`\nFOUND ${t.symbol} (${t.mint})`);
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
    
    // Fetch all trades and analyze them
    const allTrades = await Trade.find({ mint: t.mint }).sort({ timestamp: 1 }).limit(100).lean();
    console.log(`\nFirst 100 Trades:`);
    let idx = 0;
    for (const trade of allTrades) {
      console.log(`[${idx++}] ${trade.timestamp.toISOString()} | ${trade.side} | Amount: ${trade.amountToken} | Wallet: ${trade.wallet}`);
    }
  }
  process.exit(0);
}
run().catch(console.error);
