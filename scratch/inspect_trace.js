require('dotenv').config({ path: '/var/www/master_pump/.env' });
const mongoose = require('mongoose');

async function inspectDoc() {
  await mongoose.connect(process.env.MONGO_URI);
  const doc = await mongoose.connection.db.collection('decisiontraces').findOne({ isShadowSignal: true });
  console.log('Sample Shadow Doc:', JSON.stringify(doc, null, 2));
  
  const anyDoc = await mongoose.connection.db.collection('decisiontraces').findOne({});
  console.log('Sample Any Trace Doc:', JSON.stringify(anyDoc, null, 2));

  process.exit(0);
}

inspectDoc();
