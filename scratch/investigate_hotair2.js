require('dotenv').config();
const mongoose = require('mongoose');
const Token = require('./dist/models/Token').default;
const DecisionTrace = require('./dist/models/DecisionTrace').default;

async function run() {
  const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
  console.log('Connecting to MongoDB...', uri);
  await mongoose.connect(uri);
  const token = await Token.findOne({ symbol: 'HOTAIR' }).sort({ firstSeenAt: -1 }).lean();
  if (!token) {
    console.log("NOT FOUND");
  } else {
    console.log("=== TOKEN ===");
    console.log(JSON.stringify(token, null, 2));
    const trace = await DecisionTrace.findOne({ token: token.mint }).lean();
    console.log("=== TRACE ===");
    console.log(JSON.stringify(trace, null, 2));
  }
  process.exit(0);
}
run().catch(console.error);
