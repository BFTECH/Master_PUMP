const { MongoClient } = require('mongodb');
require('dotenv').config();

async function run() {
  const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db();
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const tokens1h = await db.collection('tokens').countDocuments({ firstSeenAt: { $gte: oneHourAgo } });
    const tokens24h = await db.collection('tokens').countDocuments({ firstSeenAt: { $gte: twentyFourHoursAgo } });
    const totalTokens = await db.collection('tokens').estimatedDocumentCount();

    console.log(JSON.stringify({
      last1Hour: tokens1h,
      last24Hours: tokens24h,
      averagePerHour24h: tokens24h / 24,
      totalTokens: totalTokens
    }, null, 2));

  } catch(e) {
    console.error(e);
  } finally {
    await client.close();
  }
}
run();
