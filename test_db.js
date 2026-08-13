const mongoose = require('mongoose');
async function run() {
    await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
    const IdentityCorrelation = require('./dist/models/IdentityCorrelation').default;
    const verified = await IdentityCorrelation.find({ status: 'VERIFIED' }).lean();
    console.log("Verified:", verified);
    process.exit(0);
}
run();
