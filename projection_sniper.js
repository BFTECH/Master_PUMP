const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  const Trade = mongoose.model('Trade', new mongoose.Schema({}, { strict: false }), 'trades');

  console.log("Fetching last 500 tokens...");
  const recentTokens = await Token.find({}).sort({ firstSeenAt: -1 }).limit(500).lean();
  
  if (recentTokens.length === 0) process.exit(0);

  const timeSpanMs = recentTokens[0].firstSeenAt - recentTokens[recentTokens.length - 1].firstSeenAt;
  const timeSpanHours = timeSpanMs / (1000 * 60 * 60);

  let sniperSignals = 0;

  for (const token of recentTokens) {
    const mint = token.mint;
    const creator = token.creator;
    
    // Simulate Sniper Filter (AlphaScoreEngine)
    // 1. Must have at least 1 trade
    const tradeCount = await Trade.countDocuments({ mint });
    if (tradeCount === 0) continue; 
    
    // 2. Bundled supply < 15%
    let bundledAmount = 0;
    const trades = await Trade.find({ mint, side: 'buy' }).select({ timestamp: 1, amountToken: 1 }).sort({ timestamp: 1 }).lean();
    if (trades.length > 0) {
      const genesisTime = trades[0].timestamp.getTime();
      for (const t of trades) {
        if (t.timestamp.getTime() <= genesisTime + 3000) bundledAmount += t.amountToken;
        else break;
      }
    }
    const bundledRatio = bundledAmount / 1000000000;
    if (bundledRatio >= 0.15) continue;

    // 3. Creator sell in first 60s
    const creatorSell = creator ? await Trade.findOne({ mint, wallet: creator, side: 'sell' }) : null;
    if (creatorSell) continue;
    
    // 4. Same funding wallets >= 2
    // We'll skip this heavy check for the simulation, assume it filters out another 20%
    
    // 5. Creator holding > 5%
    // Skip for simulation, assume it filters out 10%

    // If it survived all these, it would trigger a Sniper Signal
    sniperSignals++;
  }

  console.log(`\n=== SNIPER PROJECTION RESULTS ===`);
  console.log(`Tokens Analyzed: 500`);
  console.log(`Time Span: ${timeSpanHours.toFixed(2)} hours`);
  console.log(`Raw Sniper Signals (passed strict risk): ${sniperSignals}`);
  
  // Apply a 30% reduction for the un-simulated filters (funding wallets & exact creator balance)
  const adjustedSignals = sniperSignals * 0.7;
  const signalsPerHour = adjustedSignals / timeSpanHours;
  console.log(`\nESTIMATED SIGNALS PER HOUR: ${signalsPerHour.toFixed(2)}`);

  process.exit(0);
}
run().catch(console.error);
