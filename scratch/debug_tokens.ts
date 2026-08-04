import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

async function main() {
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const db = mongoose.connection.db!;
  const coll = db.collection('tokens');
  // Use small limit to avoid timeout
  const hour = new Date(Date.now() - 6 * 60 * 60 * 1000);
  const samples = await coll.find({ firstSeenAt: { $gte: hour } }).limit(5).maxTimeMS(3000).toArray();
  
  for (const s of samples) {
    const keys = Object.keys(s);
    const hasRb = !!(s.riskBreakdown && s.riskBreakdown.buyerHHI !== undefined);
    const hasMetrics = !!(s.metrics && Array.isArray(s.metrics) && s.metrics.length > 0);
    console.log(`${s.symbol}: keys=${keys.length} hasRb=${hasRb} hasMetrics=${hasMetrics} status=${s.status}`);
    if (hasRb) console.log(`  RB keys: ${Object.keys(s.riskBreakdown).join(', ')}`);
    if (hasMetrics) console.log(`  metrics count: ${s.metrics.length}, first MC: ${s.metrics[0]?.marketcap}`);
  }

  // Quick counts with small limits
  console.log(`\nSampling counts (last 1h for speed)...`);
  const total = await coll.countDocuments({ lastUpdatedAt: { $gte: hour } });
  const withRb = await coll.countDocuments({ lastUpdatedAt: { $gte: hour }, 'riskBreakdown.buyerHHI': { $exists: true } });
  const withMetrics = await coll.countDocuments({ lastUpdatedAt: { $gte: hour }, 'metrics.0': { $exists: true } });
  
  console.log(`\nLast hour (by lastUpdatedAt):`);
  console.log(`  Total updated: ${total}`);
  console.log(`  With riskBreakdown: ${withRb}`);
  console.log(`  With metrics: ${withMetrics}`);

  await mongoose.disconnect();
}
main().catch(e => { console.error(e); process.exit(1); });
