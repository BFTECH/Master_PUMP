/**
 * backtest_explore.ts
 * Explora los datos disponibles para el backtest de Bonding Curve.
 * Escribe resultados en back_2.txt
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config({ path: '/var/www/master_pump/.env' });

const OUT = '/root/workspace/master_pump/back_2.txt';
const GRADUATION_MC = 75_000;
const THRESHOLDS = [40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90];

function log(msg: string) {
  console.log(msg);
  fs.appendFileSync(OUT, msg + '\n');
}

async function main() {
  await mongoose.connect(process.env.MONGO_URI!);
  const db = mongoose.connection.db!;
  const tokens = db.collection('tokens');
  fs.writeFileSync(OUT, '');

  log('═══════════════════════════════════════════════════');
  log('  BONDING CURVE BACKTEST — EXPLORACIÓN DE DATOS');
  log('═══════════════════════════════════════════════════');
  log('');

  // 1. Total tokens
  const total = await tokens.countDocuments({});
  log('📊 TOTAL TOKENS: ' + total.toLocaleString());
  log('');

  // 2. By status
  log('── STATUS DISTRIBUTION ──');
  const byStatus = await tokens.aggregate([
    { $group: { _id: '$status', count: { $sum: 1 } } },
    { $sort: { count: -1 } }
  ]).toArray();
  for (const s of byStatus) {
    log('  ' + (s._id || 'null').toString().padEnd(25) + (s.count as number).toLocaleString());
  }
  log('');

  // 3. Graduated details
  const graduated = await tokens.countDocuments({ status: 'graduated' });
  log('🎓 GRADUADOS: ' + graduated.toLocaleString());
  const gradedWithMetrics = await tokens.countDocuments({ status: 'graduated', 'metrics.0': { $exists: true } });
  log('   Con metrics[]: ' + gradedWithMetrics.toLocaleString());
  log('');

  // 4. Graduated token sample
  log('── SAMPLE: 3 GRADUATED TOKENS ──');
  const sample = await tokens.find({ status: 'graduated' }).limit(3).toArray();
  for (const t of sample) {
    log('  Token: ' + (t.symbol || '?') + ' (' + t.mint.substring(0, 8) + '...)');
    log('  firstSeenAt: ' + (t.firstSeenAt || '?'));
    log('  graduatedAt: ' + (t.graduatedAt || '?'));
    log('  marketcap: $' + ((t.marketcap || 0) / 1000).toFixed(1) + 'k');
    log('  metrics entries: ' + (t.metrics?.length || 0));
    if (t.metrics && t.metrics.length > 0) {
      const first = t.metrics[0];
      const last = t.metrics[t.metrics.length - 1];
      log('  first metric: MC=$' + ((first.marketcap || 0) / 1000).toFixed(1) + 'k at ' + first.timestamp);
      log('  last metric:  MC=$' + ((last.marketcap || 0) / 1000).toFixed(1) + 'k at ' + last.timestamp);
    }
    log('');
  }

  // 5. Metrics array sizes
  log('── METRICS ARRAY SIZES ──');
  const withMetrics = await tokens.countDocuments({ 'metrics.0': { $exists: true } });
  log('  Tokens with metrics: ' + withMetrics.toLocaleString());
  const sizeSample = await tokens.aggregate([
    { $match: { 'metrics.0': { $exists: true } } },
    { $sample: { size: 200 } },
    { $project: { metricCount: { $size: '$metrics' } } }
  ]).toArray();
  const sizes = sizeSample.map(s => s.metricCount as number).sort((a, b) => a - b);
  if (sizes.length > 0) {
    const avg = sizes.reduce((a, b) => a + b, 0) / sizes.length;
    log('  Sample: ' + sizes.length + ' tokens');
    log('  Avg: ' + avg.toFixed(1) + ' | Min: ' + sizes[0] + ' | P25: ' + sizes[Math.floor(sizes.length * 0.25)] + ' | Median: ' + sizes[Math.floor(sizes.length * 0.5)] + ' | P75: ' + sizes[Math.floor(sizes.length * 0.75)] + ' | Max: ' + sizes[sizes.length - 1]);
  }
  log('');

  // 6. Thresholds
  log('── BONDING CURVE THRESHOLDS (Graduation MC = $' + (GRADUATION_MC / 1000).toFixed(0) + 'k) ──');
  for (const pct of THRESHOLDS) {
    const mc = (GRADUATION_MC * pct / 100);
    log('  ' + pct + '% → $' + (mc / 1000).toFixed(1) + 'k MC');
  }
  log('');

  // 7. Threshold crossing counts
  log('── TOKENS CROSSING EACH THRESHOLD (last 14 days) ──');
  const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  for (const pct of THRESHOLDS) {
    const mc = GRADUATION_MC * pct / 100;
    const crossed = await tokens.countDocuments({ firstSeenAt: { $gte: twoWeeksAgo }, marketcap: { $gte: mc } });
    const crossedGrad = await tokens.countDocuments({ firstSeenAt: { $gte: twoWeeksAgo }, marketcap: { $gte: mc }, status: 'graduated' });
    const gradRate = crossed > 0 ? (crossedGrad / crossed * 100).toFixed(1) : '0.0';
    log('  ' + String(pct).padStart(2) + '% ($' + (mc / 1000).toFixed(1) + 'k): ' + String(crossed).padStart(6) + ' tokens → ' + String(crossedGrad).padStart(4) + ' grad (' + gradRate + '%)');
  }
  log('');

  // 8. Viability
  log('── VIABILITY ──');
  const at90 = await tokens.countDocuments({ firstSeenAt: { $gte: twoWeeksAgo }, marketcap: { $gte: GRADUATION_MC * 0.9 } });
  const grad90 = await tokens.countDocuments({ firstSeenAt: { $gte: twoWeeksAgo }, marketcap: { $gte: GRADUATION_MC * 0.9 }, status: 'graduated' });
  log('  At 90%: ' + at90 + ' tokens, ' + grad90 + ' graduated (' + (at90 > 0 ? (grad90 / at90 * 100).toFixed(1) : '0') + '%)');
  const at60 = await tokens.countDocuments({ firstSeenAt: { $gte: twoWeeksAgo }, marketcap: { $gte: GRADUATION_MC * 0.6 } });
  const grad60 = await tokens.countDocuments({ firstSeenAt: { $gte: twoWeeksAgo }, marketcap: { $gte: GRADUATION_MC * 0.6 }, status: 'graduated' });
  log('  At 60%: ' + at60 + ' tokens, ' + grad60 + ' graduated (' + (at60 > 0 ? (grad60 / at60 * 100).toFixed(1) : '0') + '%)');
  log('');

  // 9. Metrics granularity
  log('── METRICS GRANULARITY (last 10 snapshots of 3 graduated tokens) ──');
  const gradSample = await tokens.aggregate([
    { $match: { status: 'graduated', 'metrics.0': { $exists: true } } },
    { $sample: { size: 3 } },
    { $project: { symbol: 1, metrics: { $slice: ['$metrics', -10] } } }
  ]).toArray();
  for (const t of gradSample) {
    log('  ' + (t.symbol || '?'));
    for (const m of (t.metrics || []) as any[]) {
      const mc = (m.marketcap || 0) / 1000;
      const ts = new Date(m.timestamp).toISOString().substring(11, 19);
      log('    ' + ts + ' MC=$' + mc.toFixed(1) + 'k buys=' + (m.buyCount || 0) + ' sells=' + (m.sellCount || 0) + ' holders=' + (m.holders || 0));
    }
    log('');
  }

  log('═══════════════════════════════════════════════════');
  log('  EXPLORACIÓN COMPLETA');
  log('═══════════════════════════════════════════════════');

  await mongoose.disconnect();
  console.log('DONE');
}

main().catch(e => {
  console.error('FATAL:', e.message);
  process.exit(1);
});
