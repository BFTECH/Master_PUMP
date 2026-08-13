const mongoose = require('mongoose');

async function main() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  const db = mongoose.connection.db;
  const identity = await db.collection('fomoidentities').findOne({ handle: 'okmaya' });
  console.log('Okmaya FomoIdentity:', identity);
  
  const smart = await db.collection('smartwallets').findOne({ "tags": { $regex: /okmaya/i } });
  console.log('Okmaya SmartWallet:', smart);
  process.exit(0);
}
main().catch(console.error);
