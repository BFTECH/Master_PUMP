const { MongoClient } = require('mongodb');
require('dotenv').config();

async function run() {
  const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db();
    const mint = '7Ti91qnWLcPvzJZXPD4r5QJbM52wq94M1vTz47fXpump';
    const token = await db.collection('tokens').findOne({ mint });
    console.log('=== TOKEN ===');
    console.log(JSON.stringify(token, null, 2));

    const events = await db.collection('immutableevents').find({ mint }).sort({ timestamp: -1 }).limit(3).toArray();
    console.log('\n=== LAST 3 EVENTS ===');
    console.log(JSON.stringify(events, null, 2));

    const trace = await db.collection('decisiontraces').findOne({ token: mint });
    console.log('\n=== DECISION TRACE ===');
    console.log(JSON.stringify(trace, null, 2));

  } catch(e) {
    console.error(e);
  } finally {
    await client.close();
  }
}
run();
