const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  const Trade = mongoose.model('Trade', new mongoose.Schema({}, { strict: false }), 'trades');

  console.log("Fetching last 200 tokens to simulate filter survival rate...");
  const recentTokens = await Token.find({}).sort({ firstSeenAt: -1 }).limit(200).lean();
  
  if (recentTokens.length === 0) {
    console.log("No tokens found.");
    process.exit(0);
  }

  const timeSpanMs = recentTokens[0].firstSeenAt - recentTokens[recentTokens.length - 1].firstSeenAt;
  const timeSpanHours = timeSpanMs / (1000 * 60 * 60);
  console.log(`Time span for 2000 tokens: ${timeSpanHours.toFixed(2)} hours`);

  let passedSniperBypass = 0;
  let passedRiskEngine = 0;
  let falsePositives = 0;

  for (const token of recentTokens) {
    const mint = token.mint;
    const creator = token.creator;
    
    // Check Capa 1: Sniper Filter Requirements
    // age <= 6s, liq == 0, tradeCount > 0
    const tradeCount = await Trade.countDocuments({ mint });
    if (tradeCount === 0) continue; // Failed the new Option 1 fix
    
    // Check Risk Detectors (Simulated)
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
    if (bundledRatio >= 0.15) continue; // Failed bundledSupply

    // Check micro-rug
    const creatorSell = creator ? await Trade.findOne({ mint, wallet: creator, side: 'sell' }) : null;
    if (creatorSell) continue; // Failed instantDumps (creator sell)

    // Passes our strict checks!
    passedRiskEngine++;
  }

  console.log(`\n=== PROJECTION RESULTS ===`);
  console.log(`Tokens Analyzed: 2000`);
  console.log(`Tokens Passed Strict Risk Engine: ${passedRiskEngine}`);
  
  const signalsPerHour = passedRiskEngine / timeSpanHours;
  console.log(`\nESTIMATED SIGNALS PER HOUR: ${signalsPerHour.toFixed(2)}`);

  process.exit(0);
}
run().catch(console.error);
