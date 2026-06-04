import { connectDB } from './src/utils/db';

async function main() {
  await connectDB();
  
  const { riskAnalysisQueue } = await import('./src/queue/queues');

  console.log('=== DRAINING STALE BACKLOG ===\n');

  // Let's get initial count
  const initialWaiting = await riskAnalysisQueue.getJobCounts('waiting');
  console.log(`Initial waiting jobs in pulse-risk-analysis: ${initialWaiting.waiting}`);

  if (initialWaiting.waiting === 0) {
    console.log('No waiting jobs to clean.');
    process.exit(0);
  }

  // Clean jobs older than 2 hours (2 * 60 * 60 * 1000 ms)
  const gracePeriodMs = 2 * 60 * 60 * 1000;
  console.log(`Cleaning waiting jobs older than ${gracePeriodMs / 1000 / 60} minutes...`);
  
  const cleaned = await riskAnalysisQueue.clean(gracePeriodMs, 20000, 'waiting');
  console.log(`Successfully cleaned ${cleaned.length} stale jobs from the queue.`);

  const finalWaiting = await riskAnalysisQueue.getJobCounts('waiting');
  console.log(`Remaining waiting jobs in pulse-risk-analysis: ${finalWaiting.waiting}`);

  process.exit(0);
}

main().catch(err => {
  console.error('Error running script:', err);
  process.exit(1);
});
