require('dotenv').config({ path: '/var/www/master_pump/.env' });
const mongoose = require('mongoose');

async function audit() {
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;

  const now = Date.now();
  const h24 = new Date(now - 24 * 60 * 60 * 1000);

  // All alerts
  const totalAlerts = await db.collection('alerts').countDocuments();
  const alerts24h = await db.collection('alerts').find({ createdAt: { $gte: h24 } }).toArray();

  // All shadow traces
  const totalShadow = await db.collection('decisiontraces').countDocuments({ isShadowSignal: true });
  const shadow24h = await db.collection('decisiontraces').find({ isShadowSignal: true, createdAt: { $gte: h24 } }).toArray();

  console.log('=== RESUMEN GENERAL DB ===');
  console.log(`Total Alertas acumuladas (Prod): ${totalAlerts}`);
  console.log(`Alertas Prod últimas 24h: ${alerts24h.length}`);
  console.log(`Total Traces Modo Sombra acumulados: ${totalShadow}`);
  console.log(`Traces Modo Sombra últimas 24h: ${shadow24h.length}`);

  const shadowRecords = await db.collection('decisiontraces').find({ isShadowSignal: true }).toArray();
  
  console.log('\n--- DETALLE DE TODOS LOS TRACES SOMBRA ---');
  for (const s of shadowRecords) {
    console.log(`Mint: ${s.tokenMint || s.mint} | Timestamp: ${s.createdAt} | maxMc: $${s.maxObservedMc || 0} | outcome: ${s.finalOutcome || 'N/A'}`);
  }

  // Tokens performance for Prod 24h
  const prodMints = alerts24h.map(a => a.tokenMint);
  const prodTokens = await db.collection('tokens').find({ mint: { $in: prodMints } }).toArray();
  console.log('\n--- DETALLE DE ALERTAS PROD (ÚLTIMAS 24H) ---');
  for (const a of alerts24h) {
    const t = prodTokens.find(tok => tok.mint === a.tokenMint);
    console.log(`Mint: ${a.tokenMint} | Time: ${a.createdAt} | Symbol: ${t ? t.symbol : 'N/A'} | Marketcap: $${t ? t.marketcap : 0} | Status: ${t ? t.status : 'N/A'}`);
  }

  process.exit(0);
}

audit().catch(console.error);
