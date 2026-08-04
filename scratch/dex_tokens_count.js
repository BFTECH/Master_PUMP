require('dotenv').config({ path: '/var/www/master_pump/.env' });
const mongoose = require('mongoose');

async function countDexTokens() {
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;

  const now = new Date();
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Group tokens by source in the last 24 hours
  const pipeline = [
    { $match: { firstSeenAt: { $gte: twentyFourHoursAgo } } },
    { $group: { _id: '$source', count: { $sum: 1 } } }
  ];

  const results = await db.collection('tokens').aggregate(pipeline).toArray();

  console.log('====================================================');
  console.log('      📊 ESTADÍSTICAS DE TOKENS PROCESADOS (24h)     ');
  console.log('====================================================');
  console.log(`Fecha de inicio: ${twentyFourHoursAgo.toISOString()}`);
  console.log(`Fecha de fin:    ${now.toISOString()}\n`);

  let total = 0;
  let meteoraCount = 0;
  let raydiumCount = 0;
  
  results.forEach(res => {
    const source = res._id || 'unknown';
    console.log(` - ${source.toUpperCase()}: ${res.count} tokens`);
    total += res.count;
    if (source === 'meteora') meteoraCount = res.count;
    if (source === 'raydium') raydiumCount = res.count;
  });

  console.log(`\nTotal de tokens procesados (todas las fuentes): ${total}`);

  process.exit(0);
}

countDexTokens().catch(console.error);
