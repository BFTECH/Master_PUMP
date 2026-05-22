import mongoose from 'mongoose';
import dotenv from 'dotenv';
import DistributedEntrySession from './src/models/DistributedEntrySession';
import DistributedEntryAllocation from './src/models/DistributedEntryAllocation';

dotenv.config();

async function run() {
  await mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump');
  
  const lastSessions = await DistributedEntrySession.find().sort({ createdAt: -1 }).limit(3);
  console.log(`Found ${lastSessions.length} recent sessions:`);
  
  for (const session of lastSessions) {
    console.log(`\nSession ID: ${session._id}`);
    console.log(`Status: ${session.status}`);
    console.log(`Total Tx Sent: ${session.totalTxSent}`);
    console.log(`Total Tx Success: ${session.totalTxSuccess}`);
    console.log(`Total Tx Failed: ${session.totalTxFailed}`);
    console.log(`Error Message: ${session.errorMessage}`);
    console.log(`Created At: ${session.createdAt}`);
    
    const allocations = await DistributedEntryAllocation.find({ sessionId: session._id });
    console.log(`Allocations (${allocations.length}):`);
    for (const alloc of allocations) {
      console.log(`  - Wallet: ${alloc.walletAddress}`);
      console.log(`    Status: ${alloc.status}`);
      console.log(`    Amount SOL: ${alloc.amountSol}`);
      console.log(`    Amount Token Bought: ${alloc.amountTokenBought}`);
      console.log(`    Error: ${alloc.error}`);
    }
  }
  
  process.exit(0);
}
run().catch(console.error);
