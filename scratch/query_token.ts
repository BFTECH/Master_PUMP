import mongoose from 'mongoose';
import * as dotenv from 'dotenv';
dotenv.config();

const uri = process.env.MONGO_URI;

const tokenSchema = new mongoose.Schema({}, { strict: false });
const Token = mongoose.model('Token', tokenSchema, 'tokens');

const traceSchema = new mongoose.Schema({}, { strict: false });
const Trace = mongoose.model('DecisionTrace', traceSchema, 'decisiontraces');

const tradeSchema = new mongoose.Schema({}, { strict: false });
const Trade = mongoose.model('Trade', tradeSchema, 'trades');

async function run() {
  const mint = 'A13oRB9FFaiUjfi6LdCg6p9ka1u8SfGkUFs4SKvPpump';
  await mongoose.connect(uri as string);
  
  const token = await Token.findOne({ mint }).lean();
  console.log('=== TOKEN ===');
  console.log(JSON.stringify(token, null, 2));
  
  const trace = await Trace.findOne({ token: mint }).lean();
  console.log('=== TRACE ===');
  console.log(JSON.stringify(trace, null, 2));

  const tradesCount = await Trade.countDocuments({ mint });
  const uniqueWallets = (await Trade.distinct('wallet', { mint })).length;
  console.log('=== TRADES INFO ===');
  console.log(`Total Trades: ${tradesCount}, Unique Wallets: ${uniqueWallets}`);

  mongoose.disconnect();
}
run().catch(console.error);
