require('dotenv').config({ path: '/var/www/master_pump/.env' });
const mongoose = require('mongoose');

async function runAccurateAudit() {
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;

  const now = new Date();
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  console.log('====================================================');
  console.log('   📊 INFORME DE AUDITORÍA DETALLADA: MODO SOMBRA  ');
  console.log('====================================================');
  console.log(`Fecha de ejecución: ${now.toISOString()}\n`);

  // 1. Production Alerts (last 24h)
  const prodAlerts = await db.collection('alerts').find({
    createdAt: { $gte: twentyFourHoursAgo }
  }).toArray();

  // Total Prod Alerts all time
  const totalProdAlerts = await db.collection('alerts').countDocuments();

  // 2. Shadow Traces (last 24h & total)
  const shadowTracesAll = await db.collection('decisiontraces').find({ isShadowSignal: true }).toArray();
  const shadowTraces24h = shadowTracesAll.filter(t => new Date(t.timestamp || t.createdAt) >= twentyFourHoursAgo);

  console.log(`1. SEÑALES GENERADAS:`);
  console.log(` - Producción (<=60s) [Últimas 24h]: ${prodAlerts.length} señales (Total Histórico: ${totalProdAlerts})`);
  console.log(` - Modo Sombra (60s-120s) [Últimas 24h]: ${shadowTraces24h.length} señales (Total Histórico: ${shadowTracesAll.length})\n`);

  // Evaluate Production Alerts (24h)
  const prodMints = prodAlerts.map(a => a.tokenMint);
  const prodTokens = await db.collection('tokens').find({ mint: { $in: prodMints } }).toArray();
  const prodTokenMap = new Map(prodTokens.map(t => [t.mint, t]));

  let prodWinners30k = 0, prodWinners50k = 0, prodWinners100k = 0, prodRugs = 0;
  for (const a of prodAlerts) {
    const t = prodTokenMap.get(a.tokenMint);
    const mc = t ? (t.marketcap || 0) : 0;
    const status = t ? t.status : 'unknown';

    if (mc >= 100000) prodWinners100k++;
    if (mc >= 50000) prodWinners50k++;
    if (mc >= 30000) prodWinners30k++;

    if (status === 'rug' || status === 'dead' || mc < 30000) {
      prodRugs++;
    }
  }

  // Evaluate Shadow Traces (All & 24h)
  const shadowMints = Array.from(new Set(shadowTracesAll.map(s => s.token)));
  const shadowTokens = await db.collection('tokens').find({ mint: { $in: shadowMints } }).toArray();
  const shadowTokenMap = new Map(shadowTokens.map(t => [t.mint, t]));

  let shadowWinners30k = 0, shadowWinners50k = 0, shadowWinners100k = 0, shadowRugs = 0, shadowDead = 0;
  
  console.log('--- DETALLE DE SEÑALES EN MODO SOMBRA ---');
  shadowTracesAll.forEach((s, idx) => {
    const t = shadowTokenMap.get(s.token);
    const currentMc = t ? (t.marketcap || 0) : 0;
    const maxMc = Math.max(s.maxObservedMc || 0, currentMc);
    const status = t ? t.status : (s.finalOutcome || 'unknown');
    const ageSeconds = s.tokenAgeAtDecisionMs ? (s.tokenAgeAtDecisionMs / 1000).toFixed(1) : 'N/A';

    if (maxMc >= 100000) shadowWinners100k++;
    if (maxMc >= 50000) shadowWinners50k++;
    if (maxMc >= 30000) shadowWinners30k++;
    
    if (status === 'rug' || status === 'dead' || maxMc < 30000) {
      shadowRugs++;
    } else {
      shadowDead++;
    }

    console.log(` [#${idx + 1}] Mint: ${s.token} | Edad: ${ageSeconds}s | MC Actual/Peak: $${currentMc} / $${maxMc} | Estado: ${status} | Timestamp: ${s.timestamp}`);
  });

  console.log(`\n2. RENDIMIENTO Y WINNERS EN MODO SOMBRA (60s - 120s):`);
  console.log(` - Total evaluados: ${shadowTracesAll.length}`);
  console.log(` - Winners >= $30k: ${shadowWinners30k} (${((shadowWinners30k / (shadowTracesAll.length || 1)) * 100).toFixed(1)}%)`);
  console.log(` - Winners >= $50k: ${shadowWinners50k} (${((shadowWinners50k / (shadowTracesAll.length || 1)) * 100).toFixed(1)}%)`);
  console.log(` - Winners >= $100k: ${shadowWinners100k} (${((shadowWinners100k / (shadowTracesAll.length || 1)) * 100).toFixed(1)}%)`);
  console.log(` - Rugs / Falsos Positivos (< $30k o rug/dead): ${shadowRugs} (${((shadowRugs / (shadowTracesAll.length || 1)) * 100).toFixed(1)}%)`);

  console.log(`\n3. COMPARATIVA PRODUCCIÓN (<=60s) VS SOMBRA (60s-120s) EN LAS ÚLTIMAS 24H:`);
  console.log(` - Alertas Prod (<=60s): ${prodAlerts.length}`);
  console.log(`   * Win Rate (>= $30k): ${((prodWinners30k / (prodAlerts.length || 1)) * 100).toFixed(1)}%`);
  console.log(`   * FPR / Rug Rate: ${((prodRugs / (prodAlerts.length || 1)) * 100).toFixed(1)}%`);
  console.log(` - Alertas Sombra (60s-120s): ${shadowTraces24h.length}`);
  const shadow24hWinners = shadowTraces24h.filter(s => {
    const t = shadowTokenMap.get(s.token);
    const mc = t ? t.marketcap : (s.maxObservedMc || 0);
    return mc >= 30000;
  }).length;
  console.log(`   * Win Rate (>= $30k): ${((shadow24hWinners / (shadowTraces24h.length || 1)) * 100).toFixed(1)}%`);

  process.exit(0);
}

runAccurateAudit().catch(console.error);
