import { connectDB } from './src/utils/db';

async function main() {
  await connectDB();
  
  const {
    newTokensQueue,
    tokenTradesQueue,
    accountTradesQueue,
    riskAnalysisQueue,
    alphaScoringQueue,
    alertsQueue
  } = await import('./src/queue/queues');

  const queues = [
    { name: 'pulse-new-tokens', q: newTokensQueue },
    { name: 'pulse-token-trades', q: tokenTradesQueue },
    { name: 'pulse-account-trades', q: accountTradesQueue },
    { name: 'pulse-risk-analysis', q: riskAnalysisQueue },
    { name: 'pulse-alpha-scoring', q: alphaScoringQueue },
    { name: 'pulse-alerts', q: alertsQueue },
  ];

  console.log('=== BULLMQ QUEUE DIAGNOSTICS ===\n');
  
  for (const { name, q } of queues) {
    const counts = await q.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed', 'paused');
    console.log(`📬 ${name}:`);
    console.log(`   waiting:   ${counts.waiting}`);
    console.log(`   active:    ${counts.active}`);
    console.log(`   completed: ${counts.completed}`);
    console.log(`   failed:    ${counts.failed}`);
    console.log(`   delayed:   ${counts.delayed}`);
    console.log(`   paused:    ${counts.paused}`);
    console.log('');
  }

  // Check if there are any recently failed jobs in risk-analysis
  console.log('=== ÚLTIMOS 5 FAILED JOBS EN pulse-risk-analysis ===\n');
  const failedJobs = await riskAnalysisQueue.getFailed(0, 5);
  for (const job of failedJobs) {
    console.log(`Job ID: ${job.id}`);
    console.log(`  failedReason: ${job.failedReason}`);
    console.log(`  attemptsMade: ${job.attemptsMade}`);
    console.log(`  timestamp: ${new Date(job.timestamp).toISOString()}`);
    console.log(`  data: ${JSON.stringify(job.data).substring(0, 200)}`);
    console.log('');
  }

  // Check recently completed jobs 
  console.log('=== ÚLTIMOS 5 COMPLETED JOBS EN pulse-risk-analysis ===\n');
  const completedJobs = await riskAnalysisQueue.getCompleted(0, 5);
  for (const job of completedJobs) {
    console.log(`Job ID: ${job.id}`);
    console.log(`  finishedOn: ${job.finishedOn ? new Date(job.finishedOn).toISOString() : 'N/A'}`);
    console.log(`  processedOn: ${job.processedOn ? new Date(job.processedOn).toISOString() : 'N/A'}`);
    console.log(`  duration: ${job.finishedOn && job.processedOn ? (job.finishedOn - job.processedOn) + 'ms' : 'N/A'}`);
    console.log(`  data: ${JSON.stringify(job.data).substring(0, 200)}`);
    console.log('');
  }

  // Check active jobs
  console.log('=== JOBS ACTIVOS EN pulse-risk-analysis ===\n');
  const activeJobs = await riskAnalysisQueue.getActive(0, 10);
  for (const job of activeJobs) {
    console.log(`Job ID: ${job.id}`);
    console.log(`  processedOn: ${job.processedOn ? new Date(job.processedOn).toISOString() : 'N/A'}`);
    const elapsed = job.processedOn ? Date.now() - job.processedOn : 0;
    console.log(`  running for: ${(elapsed / 1000).toFixed(1)}s`);
    console.log(`  data: ${JSON.stringify(job.data).substring(0, 200)}`);
    console.log('');
  }

  // Also check alpha-scoring queue
  console.log('=== ÚLTIMOS 5 COMPLETED EN pulse-alpha-scoring ===\n');
  const alphaCompleted = await alphaScoringQueue.getCompleted(0, 5);
  for (const job of alphaCompleted) {
    console.log(`Job ID: ${job.id}`);
    console.log(`  finishedOn: ${job.finishedOn ? new Date(job.finishedOn).toISOString() : 'N/A'}`);
    console.log(`  duration: ${job.finishedOn && job.processedOn ? (job.finishedOn - job.processedOn) + 'ms' : 'N/A'}`);
    console.log('');
  }

  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
