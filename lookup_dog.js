const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const Token = mongoose.model('Token', new mongoose.Schema({}, { strict: false }), 'tokens');
  const Trade = mongoose.model('Trade', new mongoose.Schema({}, { strict: false }), 'trades');
  const Alert = mongoose.model('Alert', new mongoose.Schema({}, { strict: false }), 'alerts');

  console.log("Looking for DOG 2 YR OG...");
  const token = await Token.findOne({
    symbol: "DOG 2 YR OG"
  }).sort({ firstSeenAt: -1 }).lean();

  if (!token) {
    console.log("Could not find token.");
    process.exit(0);
  }

  console.log(`Found Token: ${token.name} (${token.symbol}) - Mint: ${token.mint}`);
  console.log(`Creator: ${token.creator}`);
  
  const trades = await Trade.find({ mint: token.mint }).sort({ timestamp: 1 }).lean();
  console.log(`\nFound ${trades.length} trades.`);
  
  let genesisTime = trades.length > 0 ? trades[0].timestamp.getTime() : 0;
  
  console.log("\nFirst 15 Trades:");
  for (let i = 0; i < Math.min(15, trades.length); i++) {
    const t = trades[i];
    const age = t.timestamp.getTime() - genesisTime;
    console.log(`[+${age}ms] ${t.side.toUpperCase()} - Wallet: ${t.wallet.slice(0,6)}... - SOL: ${t.amountSol} - Tokens: ${t.amountToken}`);
  }
  
  const alert = await Alert.findOne({ mint: token.mint }).lean();
  if (alert) {
    console.log(`\nAlert emitted at: ${alert.detectedAt}`);
    const alertAge = alert.detectedAt.getTime() - genesisTime;
    console.log(`Alert was emitted ${alertAge}ms after genesis.`);
  }

  process.exit(0);
}
run().catch(console.error);
