const mongoose = require('mongoose');
const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

async function main() {
  await mongoose.connect(mongoUri);
  const Token = mongoose.model('Token', new mongoose.Schema({}, { strict: false }), 'tokens');
  const doc = await Token.findOne({ alphaScore: { $gt: 0 } }).lean();
  console.log('Sample Token doc:', JSON.stringify(doc, null, 2));
  
  const statusCounts = await Token.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]);
  console.log('\nStatus counts in DB:', JSON.stringify(statusCounts, null, 2));
  
  process.exit(0);
}
main().catch(err => { console.error(err); process.exit(1); });
