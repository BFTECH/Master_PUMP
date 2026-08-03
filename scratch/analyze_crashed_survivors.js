import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../.env') });

const AlertSchema = new mongoose.Schema({
  tokenMint: String,
  alertType: String,
  engineVersion: String,
  createdAt: Date,
  marketcapAtAlert: Number
}, { strict: false });
const Alert = mongoose.models.Alert || mongoose.model('Alert', AlertSchema, 'alerts');

const TokenSchema = new mongoose.Schema({
  mint: String,
  symbol: String,
  status: String,
  marketcap: Number,
  liquidity: Number,
  buyVelocity: Number,
  sellVelocity: Number,
  riskScore: Number,
  holders: Number
}, { strict: false });
const Token = mongoose.models.Token || mongoose.model('Token', TokenSchema, 'tokens');

const TraceSchema = new mongoose.Schema({}, { strict: false });
const Trace = mongoose.models.DecisionTrace || mongoose.model('DecisionTrace', TraceSchema, 'decisiontraces');

async function run() {
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/master_pump');
  console.log('Connected to DB');

  // Find recent alerts with 'safe_early'
  const alerts = await Alert.find({ alertType: 'safe_early' }).sort({ createdAt: -1 }).limit(100).lean();
  console.log(`Found ${alerts.length} recent safe_early alerts.`);

  const stats = {
    crashed: 0,
    survived: 0,
    unknown: 0
  };

  const results: any[] = [];

  for (const alert of alerts) {
    const mint = (alert as any).tokenMint;
    const token = await Token.findOne({ mint }).lean();
    const trace = await Trace.findOne({ token: mint }).lean();

    if (!token) continue;
    const t = token as any;
    const tr = trace as any;

    let crashed = false;
    let survived = false;

    if (t.status === 'dead' || t.status === 'dead_early' || t.status === 'rug') {
      crashed = true;
    } else if (tr && tr.maxObservedRoi24h != null && tr.maxObservedRoi24h < 0) {
      crashed = true;
    }

    if (crashed) {
      stats.crashed++;
    } else if (t.status === 'graduated' || (tr && tr.maxObservedRoi24h > 0.5)) {
      stats.survived++;
      survived = true;
    } else {
      stats.unknown++;
    }

    results.push({
      mint,
      symbol: t.symbol,
      status: t.status,
      crashed,
      survived,
      marketcapAtAlert: (alert as any).marketcapAtAlert,
      liquidityAtNow: t.liquidity,
      buyVelocity: t.buyVelocity,
      sellVelocity: t.sellVelocity,
      riskScore: t.riskScore,
      holders: t.holders,
      entropy: tr?.last?.features?.distributionScore * 5 || 0,
      maxRoi: tr?.maxObservedRoi24h
    });
  }

  console.log(stats);
  console.log("\nSample Crashed:");
  console.table(results.filter(r => r.crashed).slice(0, 10));
  console.log("\nSample Survived:");
  console.table(results.filter(r => r.survived && !r.crashed).slice(0, 10));

  await mongoose.disconnect();
}

run().catch(console.error);
