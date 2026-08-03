import mongoose from 'mongoose';
import Token from '../src/models/Token';
import DecisionTrace from '../src/models/DecisionTrace';

async function run() {
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump');
  const tokens = await Token.find({ symbol: 'HOTAIR' }).sort({ firstSeenAt: -1 }).limit(1).lean();
  if (tokens.length === 0) {
    console.log("No token found with symbol HOTAIR");
    process.exit(0);
  }
  const token = tokens[0];
  console.log("=== TOKEN ===");
  console.log(JSON.stringify(token, null, 2));

  const trace = await DecisionTrace.findOne({ token: token.mint }).lean();
  console.log("\n=== DECISION TRACE ===");
  console.log(JSON.stringify(trace, null, 2));

  process.exit(0);
}
run().catch(console.error);
