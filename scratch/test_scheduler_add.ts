import { connectDB } from '../src/utils/db';

async function main() {
  await connectDB();
  const { riskAnalysisQueue } = await import('../src/queue/queues');
  
  console.log('Testing riskAnalysisQueue.getJob...');
  try {
    const job = await riskAnalysisQueue.getJob('risk-analysis:test-mint');
    console.log('getJob result:', job ? 'Job found' : 'No job found');
  } catch (err) {
    console.error('getJob failed:', err);
  }

  console.log('\nTesting riskAnalysisQueue.add...');
  try {
    const addedJob = await riskAnalysisQueue.add(
      'risk-analysis',
      { mint: 'test-mint' },
      { jobId: 'risk-analysis:test-mint', removeOnComplete: true, removeOnFail: true }
    );
    console.log('add result: Job successfully added with ID:', addedJob.id);
  } catch (err) {
    console.error('add failed:', err);
  }

  process.exit(0);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
