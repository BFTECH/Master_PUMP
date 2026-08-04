// Ultra-lightweight inspection — minimal queries
import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

async function main() {
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 5000 });
  const db = mongoose.connection.db!;
  const coll = db.collection('tokens');

  // 1. Sample 1 token to see field names
  console.log('1️⃣ Sampling one token with riskBreakdown...');
  const sample = await coll.findOne(
    { 'riskBreakdown.buyerHHI': { $exists: true } },
    { projection: { symbol: 1, riskBreakdown: 1, marketcap: 1, status: 1, metrics: { $slice: 3 } } }
  );
  if (sample) {
    console.log(`   Token: ${sample.symbol} | Status: ${sample.status} | MC: $${sample.marketcap}`);
    console.log(`   riskBreakdown keys: ${Object.keys(sample.riskBreakdown || {}).join(', ')}`);
    console.log(`   metrics sample: ${JSON.stringify(sample.metrics?.slice(0,2) || [])}`);
  }

  // 2. Count graduated tokens last 14d (cheap query)
  console.log('\n2️⃣ Graduated tokens (last 14d)...');
  const gradCount = await coll.countDocuments({
    status: 'graduated',
    firstSeenAt: { $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) }
  });
  console.log(`   Count: ${gradCount}`);

  // 3. Graduated + riskBreakdown  
  console.log('\n3️⃣ Graduated + riskBreakdown...');
  const gradRb = await coll.find({
    status: 'graduated',
    'riskBreakdown.buyerHHI': { $exists: true },
    firstSeenAt: { $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) }
  }).project({ symbol:1, marketcap:1, riskBreakdown:1, alphaScore:1, firstSeenAt:1, buyVelocity:1, holders:1 })
    .limit(30).maxTimeMS(5000).toArray();

  console.log(`   Found: ${gradRb.length}`);
  for (const g of gradRb) {
    const rb = g.riskBreakdown || {};
    console.log(`   ${(g.symbol||'???').padEnd(8)} MC:$${g.marketcap?.toLocaleString()?.padStart(10)||'?'} | HHI:${(rb.buyerHHI??'?').toFixed(3)} | cSell:${rb.creatorSells??'?'} | bundle:${(rb.bundledSupply??'?').toFixed(2)} | α:${g.alphaScore??'?'}`);
  }

  // 4. High marketcap tokens (not necessarily graduated) + riskBreakdown
  console.log('\n4️⃣ High MC tokens (>= $15k) + riskBreakdown, last 7d...');
  const highMc = await coll.find({
    marketcap: { $gte: 15000 },
    'riskBreakdown.buyerHHI': { $exists: true },
    firstSeenAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }
  }).project({ symbol:1, marketcap:1, riskBreakdown:1, alphaScore:1, status:1, buyVelocity:1, holders:1 })
    .limit(50).maxTimeMS(5000).toArray();

  console.log(`   Found: ${highMc.length}`);
  for (const h of highMc) {
    const rb = h.riskBreakdown || {};
    console.log(`   ${(h.symbol||'???').padEnd(8)} MC:$${h.marketcap?.toLocaleString()?.padStart(10)||'?'} | status:${h.status} | HHI:${(rb.buyerHHI??'?').toFixed(3)} | cSell:${rb.creatorSells??'?'} | bundle:${(rb.bundledSupply??'?').toFixed(2)} | α:${h.alphaScore??'?'}`);
  }

  // 5. Token count analyzed in last 24h
  console.log('\n5️⃣ Token counts (last 24h)...');
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const total24h = await coll.countDocuments({ firstSeenAt: { $gte: day } });
  const withRb24h = await coll.countDocuments({ firstSeenAt: { $gte: day }, 'riskBreakdown.buyerHHI': { $exists: true } });
  console.log(`   Total: ${total24h} | With riskBreakdown: ${withRb24h}`);

  // 6. Check Alert collection for safe_early counts
  console.log('\n6️⃣ Safe_early alerts (last 7d)...');
  const alertsColl = db.collection('alerts');
  const alertCount = await alertsColl.countDocuments({
    alertType: 'safe_early',
    createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }
  });
  console.log(`   Count: ${alertCount}`);

  // Show recent safe_early
  const recentAlerts = await alertsColl.find({
    alertType: 'safe_early',
    createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }
  }).project({ tokenMint:1, createdAt:1, telegramSent:1, 'scoreSnapshot.alphaScore':1 })
    .sort({ createdAt: -1 }).limit(10).maxTimeMS(5000).toArray();

  for (const a of recentAlerts) {
    const token = await coll.findOne({ mint: a.tokenMint }, { projection: { symbol:1, marketcap:1, riskBreakdown:1 } }).maxTimeMS(3000);
    console.log(`   ${token?.symbol||'?'} | ${a.createdAt.toISOString()} | sent:${a.telegramSent} | MC:$${token?.marketcap||'?'}`);
  }

  await mongoose.disconnect();
  console.log('\n✅ Done.');
}
main().catch(e => { console.error(e); process.exit(1); });
