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
    const sixHoursAgo = new Date(now.getTime() - 6 * 60 * 60 * 1000);
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const alerts1h = await db.collection('alerts').countDocuments({ createdAt: { $gte: oneHourAgo } });
    const alerts6h = await db.collection('alerts').countDocuments({ createdAt: { $gte: sixHoursAgo } });
    const alerts24h = await db.collection('alerts').countDocuments({ createdAt: { $gte: twentyFourHoursAgo } });

    console.log(JSON.stringify({
      last1Hour: alerts1h,
      last6Hours: alerts6h,
      last24Hours: alerts24h
    }, null, 2));

  } catch(e) {
    console.error(e);
  } finally {
    await client.close();
  }
}
run();
