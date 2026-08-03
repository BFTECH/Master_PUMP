const { MongoClient } = require('mongodb');
require('dotenv').config();

async function run() {
  const uri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db();
    
    // Check both $NOOT and NOOT
    const token = await db.collection('tokens').findOne(
      { symbol: { $in: ['NOOT', '$NOOT'] } },
      { sort: { firstSeenAt: -1 } }
    );
    
    if (!token) {
      console.log('NOT FOUND');
      return;
    }
    
    console.log('=== TOKEN ===');
    console.log(JSON.stringify(token, null, 2));

    const trace = await db.collection('decisiontraces').findOne({ token: token.mint });
    console.log('\n=== DECISION TRACE ===');
    console.log(JSON.stringify(trace, null, 2));

  } catch(e) {
    console.error(e);
  } finally {
    await client.close();
  }
}
run();
