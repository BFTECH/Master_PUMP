import * as dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });
import mongoose from 'mongoose';

async function runDeepAudit() {
  await mongoose.connect(process.env.MONGO_URI || '');
  const db = mongoose.connection.db;

  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // 1. Alerts (Production <= 60s) last 24h
  const prodAlerts = await db.collection('alerts').find({
    createdAt: { $gte: twentyFourHoursAgo }
  }).toArray();

  // 2. Decision Traces (Shadow Mode 60s-120s) last 24h
  const shadowTraces = await db.collection('decisiontraces').find({
    isShadowSignal: true,
    createdAt: { $gte: twentyFourHoursAgo }
  }).toArray();

  // Also query all decisiontraces in general last 24h
  const allShadowTraces = await db.collection('decisiontraces').find({
    isShadowSignal: true
  }).toArray();

  console.log(`=== AUDITORÍA DETALLADA 24 HORAS ===`);
  console.log(`Alertas Producción (últimas 24h): ${prodAlerts.length}`);
  console.log(`Traces Sombra (últimas 24h): ${shadowTraces.length}`);
  console.log(`Traces Sombra (totales acumulados): ${allShadowTraces.length}`);

  // Fetch token details for prod alerts
  const prodMints = prodAlerts.map(a => a.tokenMint);
  const prodTokens = await db.collection('tokens').find({ mint: { $in: prodMints } }).toArray();
  const prodTokenMap = new Map(prodTokens.map(t => [t.mint, t]));

  let prodWinners30k = 0, prodWinners50k = 0, prodWinners100k = 0, prodRugs = 0, prodDead = 0;
  for (const a of prodAlerts) {
    const t = prodTokenMap.get(a.tokenMint);
    const mc = t ? t.marketcap : 0;
    const status = t ? t.status : 'unknown';
    if (mc >= 100000) prodWinners100k++;
    if (mc >= 50000) prodWinners50k++;
    if (mc >= 30000) prodWinners30k++;
    if (status === 'rug' || status === 'dead' || mc < 30000) prodRugs++;
  }

  // Fetch token details for shadow traces
  const shadowMints = shadowTraces.map(t => t.tokenMint || t.mint);
  const shadowTokens = await db.collection('tokens').find({ mint: { $in: shadowMints } }).toArray();
  const shadowTokenMap = new Map(shadowTokens.map(t => [t.mint, t]));

  let shadowWinners30k = 0, shadowWinners50k = 0, shadowWinners100k = 0, shadowRugs = 0, shadowDead = 0;
  for (const tr of shadowTraces) {
    const mint = tr.tokenMint || tr.mint;
    const t = shadowTokenMap.get(mint);
    const maxMc = Math.max(tr.maxObservedMc || 0, t ? t.marketcap : 0);
    const status = t ? t.status : tr.finalOutcome || 'unknown';

    if (maxMc >= 100000) shadowWinners100k++;
    if (maxMc >= 50000) shadowWinners50k++;
    if (maxMc >= 30000) shadowWinners30k++;
    
    if (status === 'rug' || status === 'dead' || maxMc < 30000) {
      shadowRugs++;
    }
  }

  console.log(`\n--- RENDIMIENTO PRODUCCIÓN (<= 60s) ---`);
  console.log(`Alertas: ${prodAlerts.length}`);
  console.log(`Ganadores >= $30k: ${prodWinners30k} (${((prodWinners30k / (prodAlerts.length || 1)) * 100).toFixed(1)}%)`);
  console.log(`Ganadores >= $50k: ${prodWinners50k} (${((prodWinners50k / (prodAlerts.length || 1)) * 100).toFixed(1)}%)`);
  console.log(`Ganadores >= $100k: ${prodWinners100k} (${((prodWinners100k / (prodAlerts.length || 1)) * 100).toFixed(1)}%)`);
  console.log(`Falsos Positivos / Rugs (< $30k o rug/dead): ${prodRugs} (${((prodRugs / (prodAlerts.length || 1)) * 100).toFixed(1)}%)`);

  console.log(`\n--- RENDIMIENTO MODO SOMBRA (60s - 120s) ---`);
  console.log(`Señales Sombra: ${shadowTraces.length}`);
  console.log(`Ganadores >= $30k: ${shadowWinners30k} (${((shadowWinners30k / (shadowTraces.length || 1)) * 100).toFixed(1)}%)`);
  console.log(`Ganadores >= $50k: ${shadowWinners50k} (${((shadowWinners50k / (shadowTraces.length || 1)) * 100).toFixed(1)}%)`);
  console.log(`Ganadores >= $100k: ${shadowWinners100k} (${((shadowWinners100k / (shadowTraces.length || 1)) * 100).toFixed(1)}%)`);
  console.log(`Falsos Positivos / Rugs (< $30k o rug/dead): ${shadowRugs} (${((shadowRugs / (shadowTraces.length || 1)) * 100).toFixed(1)}%)`);

  process.exit(0);
}

runDeepAudit().catch(err => {
  console.error(err);
  process.exit(1);
});
