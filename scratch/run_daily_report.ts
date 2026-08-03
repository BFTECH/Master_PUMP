import { connectDB } from '../src/utils/db';
import { dailyWinnersCron } from '../src/workers/DailyWinnersCron';
import { logger } from '../src/shared/logger';

async function run() {
  try {
    logger.info('Connecting to DB...');
    await connectDB();
    logger.info('Triggering Daily Winners Report...');
    await dailyWinnersCron.sendWinnersReport();
    logger.info('Report triggered successfully.');
    process.exit(0);
  } catch (error) {
    logger.error('Error triggering report:', error);
    process.exit(1);
  }
}

run();
