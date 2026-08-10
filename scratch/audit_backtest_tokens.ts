/**
 * audit_backtest_tokens.ts
 * Step-by-step audit of 10 tokens to validate ROI & drawdown calculations.
 * Output saved to mejorado.txt
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config({ path: '/var/www/master_pump/.env' });

const OUT = '/root/workspace/master_pump/mejorado.txt';
const GRAD_MC = 75_000;
const THRESHOLDS = [40, 50, 60, 70, 80, 90];

let lines: string[] = [];
function log(msg: string) { console.log(msg); lines.push(msg); }

async function auditOneToken(t: any, label: string) {
  log(`\n═══════════════════════════════════════════════════════════════`);
  log(`  ${label}: ${t.symbol || '?'} (${t.mint?.substring(0, 12)}...)`);
  log(`  Status: ${t.status} | source: ${t.source || '?'} | firstSeenAt: ${t.firstSeenAt}`);
  log(`  Top-level MC: $${(t.marketcap || 0).toFixed(0)} | Liq: $${(t.liquidity || 0).toFixed(0)}`);
  log(`  graduatedAt: ${t.graduatedAt || 'N/A'}`);
  log(`  riskBreakdown: HHI=${t.riskBreakdown?.buyerHHI ?? '?'} creatorSells=${t.riskBreakdown?.creatorSells ?? '?'}`);

  if (!t.metrics || t.metrics.length === 0) {
    log('  ❌ NO METRICS ARRAY');
    return;
  }

  const metrics = t.metrics
    .map((m: any) => ({
      ts: new Date(m.timestamp),
      mc: m.marketcap || 0,
      liq: m.liquidity || 0,
      buys: m.buyCount || 0,
      sells: m.sellCount || 0,
      holders: m.holders || 0,
    }))
    .sort((a: any, b: any) => a.ts.getTime() - b.ts.getTime());

  log(`  Metrics: ${metrics.length} snapshots`);
  log(`  ─────────────────────────────────────────────────────────`);

  // Print ALL metrics
  for (let i = 0; i < metrics.length; i++) {
    const m = metrics[i];
    const ts = m.ts.toISOString().substring(11, 19);
    log(`  [${String(i).padStart(2)}] ${ts} MC=$${m.mc.toFixed(0).padStart(8)} liq=$${m.liq.toFixed(0).padStart(6)} buys=${String(m.buys).padStart(3)} sells=${String(m.sells).padStart(3)} holders=${m.holders}`);
  }

  // For each threshold, find crossing and compute ROI/DD
  log(`  ─────────────────────────────────────────────────────────`);
  log(`  THRESHOLD ANALYSIS:`);

  for (const pct of THRESHOLDS) {
    const thMC = GRAD_MC * pct / 100;
    let crossIdx = -1;
    for (let i = 0; i < metrics.length; i++) {
      if (metrics[i].mc >= thMC) { crossIdx = i; break; }
    }

    if (crossIdx === -1) {
      log(`  ${pct}% ($${thMC}): ❌ never crossed`);
      continue;
    }

    const entryMC = metrics[crossIdx].mc;
    const entryTs = metrics[crossIdx].ts;

    // Find peak MC from entry onward
    let peakMC = entryMC;
    let peakIdx = crossIdx;
    for (let i = crossIdx; i < metrics.length; i++) {
      if (metrics[i].mc > peakMC) { peakMC = metrics[i].mc; peakIdx = i; }
    }

    // Find min MC from entry onward (for drawdown)
    let minMC = entryMC;
    let runningPeak = entryMC;
    let maxDD = 0;
    for (let i = crossIdx; i < metrics.length; i++) {
      const mc = metrics[i].mc;
      if (mc < minMC) minMC = mc;
      if (mc > runningPeak) runningPeak = mc;
      const dd = (runningPeak - mc) / Math.max(runningPeak, 1);
      if (dd > maxDD) maxDD = dd;
    }

    const roi = (peakMC - entryMC) / Math.max(entryMC, 1);
    const gradTimeSec = t.graduatedAt
      ? Math.round((new Date(t.graduatedAt).getTime() - entryTs.getTime()) / 1000)
      : -1;

    log(`  ${String(pct).padStart(2)}%: entry[${crossIdx}] MC=$${entryMC.toFixed(0)} → peak[${peakIdx}] MC=$${peakMC.toFixed(0)} | ROI=${(roi * 100).toFixed(1)}% | DD=${(maxDD * 100).toFixed(1)}% | gradTime=${gradTimeSec > 0 ? (gradTimeSec / 60).toFixed(1) + 'm' : 'N/A'} | metricsAfterEntry=${metrics.length - crossIdx - 1}`);
  }
}

async function main() {
  fs.writeFileSync(OUT, '');
  log('═══════════════════════════════════════════════');
  log('  AUDIT: Step-by-step token validation');
  log('═══════════════════════════════════════════════');
  log(`  ${new Date().toISOString()}`);
  log('');

  await mongoose.connect(process.env.MONGO_URI!);
  const col = mongoose.connection.db!.collection('tokens');

  // ── Sample 10 graduated pumpportal tokens with metrics ──
  log('── SAMPLE: 5 graduated tokens ──');

  const gradSample = await col.find({
    source: 'pumpportal',
    status: 'graduated',
    'metrics.0': { $exists: true },
    marketcap: { $gte: 30_000 },
  }).limit(5).toArray();

  for (const t of gradSample) {
    auditOneToken(t, 'GRADUATED');
  }

  // ── Sample 5 non-graduated tokens with decent MC ──
  log('');
  log('── SAMPLE: 5 non-graduated tokens ──');

  const nonGradSample = await col.find({
    source: 'pumpportal',
    status: { $in: ['dead', 'dead_early', 'rugged'] },
    'metrics.0': { $exists: true },
    marketcap: { $gte: 30_000, $lte: 200_000 },
  }).limit(5).toArray();

  for (const t of nonGradSample) {
    auditOneToken(t, 'NON-GRADUATED');
  }

  log('');
  log('═══════════════════════════════════════════════');
  log('  AUDIT COMPLETE');
  log('═══════════════════════════════════════════════');

  fs.writeFileSync(OUT, lines.join('\n'));
  await mongoose.disconnect();
  console.log('DONE → mejorado.txt');
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
