import * as dotenv from 'dotenv';
dotenv.config({ path: '/root/workspace/master_pump/.env' });

import { connectDB } from '../src/utils/db';
import { dailyWinnersCron } from '../src/workers/DailyWinnersCron';
import { QueueManager } from '../src/queue/QueueManager';

async function forceRun() {
  console.log('Connecting to DB...');
  await connectDB();
  console.log('Sending report...');
  await dailyWinnersCron.sendWinnersReport();
  console.log('Closing connections...');
  await QueueManager.closeAll();
  process.exit(0);
}

forceRun().catch(err => {
  console.error(err);
  process.exit(1);
});
