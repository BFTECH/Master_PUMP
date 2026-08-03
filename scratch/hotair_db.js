const { MongoClient } = require('mongodb');
const uri = 'mongodb://127.0.0.1:27017';
const client = new MongoClient(uri);

async function run() {
  try {
    await client.connect();
    const db = client.db('master_pump');
    const token = await db.collection('tokens').findOne({ symbol: 'HOTAIR' });
    console.log("=== TOKEN ===");
    console.log(JSON.stringify(token, null, 2));

    const events = await db.collection('immutableevents').find({ mint: '7Ti91qnWLcPvzJZXPD4r5QJbM52wq94M1vTz47fXpump', eventType: 'sell' }).sort({ timestamp: -1 }).limit(10).toArray();
    console.log("=== LAST 10 SELLS ===");
    console.log(JSON.stringify(events, null, 2));
    
  } finally {
    await client.close();
  }
}
run().catch(console.error);
