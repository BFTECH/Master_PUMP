const mongoose = require('mongoose');

async function run() {
  console.log("Connecting to MongoDB...");
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', {
    serverSelectionTimeoutMS: 5000 // 5 seconds timeout
  });
  console.log("Connected.");
  
  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');

  const symbols = ['PNUTDADTST', 'KIMCHI'];
  
  for (const sym of symbols) {
    const tokens = await Token.find({ symbol: sym }).lean();
    console.log(`Found ${tokens.length} tokens for ${sym}`);
    
    for (const t of tokens) {
      console.log(`\n=== TOKEN: ${sym} (${t.mint}) ===`);
      console.log(`First Seen: ${t.firstSeenAt}`);
      console.log(`Age check: ${new Date(t.firstSeenAt).getTime()}`);
      console.log(`Risk Breakdown: ${JSON.stringify(t.riskBreakdown, null, 2)}`);
      console.log(`Max Marketcap: ${t.marketcap}`);
      console.log(`Status: ${t.status}`);
      console.log(`Score: alpha=${t.alphaScore}, risk=${t.riskScore}, blockReason=${t.blockReason}`);
    }
  }

  process.exit(0);
}

run().catch(err => {
  console.error("Error:", err);
  process.exit(1);
});
