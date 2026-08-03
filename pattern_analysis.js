const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');
  const Trade = mongoose.model('Trade', new mongoose.Schema({}, { strict: false }), 'trades');

  console.log("Analyzing tokens for 5-minute survival patterns...");
  
  // Get 1000 recent tokens
  const recentTokens = await Token.find({}).sort({ firstSeenAt: -1 }).limit(1000).lean();
  
  const survivors = [];
  const failures = [];

  let count = 0;
  for (const token of recentTokens) {
    const mint = token.mint;
    
    // Get first and last trades within a 6-minute window
    const trades = await Trade.find({ mint }).sort({ timestamp: 1 }).limit(5000).lean();
    if (trades.length < 10) continue; // Skip completely dead tokens

    const genesisTime = trades[0].timestamp.getTime();
    
    let tradesInFirstMinute = 0;
    let uniqueWalletsInFirstMinute = new Set();
    let buyVolumeSolFirstMinute = 0;
    let maxPriceInWindow = 0;
    let initialPrice = 0;
    let priceAt5Min = 0;
    let survived = false;

    // Calc initial price (average of first 5 buys)
    let initialTokens = 0;
    let initialSol = 0;
    let initCount = 0;
    
    for (const t of trades) {
      if (t.amountToken === 0) continue;
      const price = t.amountSol / t.amountToken;
      
      const ageMs = t.timestamp.getTime() - genesisTime;
      
      if (ageMs < 60000) {
        tradesInFirstMinute++;
        uniqueWalletsInFirstMinute.add(t.wallet);
        if (t.side === 'buy') buyVolumeSolFirstMinute += t.amountSol;
      }
      
      if (initCount < 5 && t.side === 'buy') {
        initialTokens += t.amountToken;
        initialSol += t.amountSol;
        initCount++;
      }
      
      if (ageMs >= 300000 && ageMs <= 400000) { // between 5 and 6.6 mins
        if (!priceAt5Min) priceAt5Min = price;
      }
      
      if (ageMs > 400000) break;
    }

    if (initCount > 0) initialPrice = initialSol / initialTokens;
    
    // Survival condition: actively traded at 5 mins, and price at 5 mins >= initialPrice * 0.8 (didn't crash > 20%)
    if (priceAt5Min > 0 && priceAt5Min >= initialPrice * 0.8) {
      survived = true;
      survivors.push({
        mint,
        tradesFirstMin: tradesInFirstMinute,
        walletsFirstMin: uniqueWalletsInFirstMinute.size,
        volSolFirstMin: buyVolumeSolFirstMinute,
        roi: (priceAt5Min - initialPrice) / initialPrice
      });
    } else {
      failures.push({
        mint,
        tradesFirstMin: tradesInFirstMinute,
        walletsFirstMin: uniqueWalletsInFirstMinute.size,
        volSolFirstMin: buyVolumeSolFirstMinute,
      });
    }
    
    count++;
    if (survivors.length >= 30 && failures.length >= 100) break; // Enough data
  }

  // Calculate averages
  const calcAvg = (arr, key) => arr.reduce((sum, item) => sum + item[key], 0) / arr.length;

  console.log(`\n=== SURVIVORS (Total: ${survivors.length}) ===`);
  console.log(`Avg Trades in First Minute: ${calcAvg(survivors, 'tradesFirstMin').toFixed(2)}`);
  console.log(`Avg Unique Wallets First Min: ${calcAvg(survivors, 'walletsFirstMin').toFixed(2)}`);
  console.log(`Avg Buy Volume (SOL) First Min: ${calcAvg(survivors, 'volSolFirstMin').toFixed(2)} SOL`);
  console.log(`Avg ROI at 5 mins: ${(calcAvg(survivors, 'roi') * 100).toFixed(2)}%`);

  console.log(`\n=== FAILURES (Total: ${failures.length}) ===`);
  console.log(`Avg Trades in First Minute: ${calcAvg(failures, 'tradesFirstMin').toFixed(2)}`);
  console.log(`Avg Unique Wallets First Min: ${calcAvg(failures, 'walletsFirstMin').toFixed(2)}`);
  console.log(`Avg Buy Volume (SOL) First Min: ${calcAvg(failures, 'volSolFirstMin').toFixed(2)} SOL`);

  process.exit(0);
}
run().catch(console.error);
