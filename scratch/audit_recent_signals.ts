const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 10000 });

  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');

  const alertSchema = new mongoose.Schema({}, { strict: false });
  const Alert = mongoose.model('Alert', alertSchema, 'alerts');

  const tradeSchema = new mongoose.Schema({}, { strict: false });
  const Trade = mongoose.model('Trade', tradeSchema, 'trades');

  const dtSchema = new mongoose.Schema({}, { strict: false });
  const DecisionTrace = mongoose.model('DecisionTrace', dtSchema, 'decisiontraces');

  // ────────────────────────────────────────────────────────────
  // 1. Get all alerts AFTER the last fix (commit 9317aad)
  //    The fix was pushed ~Aug 1. Let's get alerts from today and yesterday.
  // ────────────────────────────────────────────────────────────
  const sinceDate = new Date('2026-08-01T00:00:00.000Z');
  const allAlerts = await Alert.find({ 
    createdAt: { $gte: sinceDate },
    alertType: { $ne: 'shadow_early_alpha' }
  }).sort({ createdAt: -1 }).lean();

  console.log(`\n╔══════════════════════════════════════════════════════════╗`);
  console.log(`║       AUDITORÍA DE SEÑALES POST-AJUSTE (Sniper Bypass)  ║`);
  console.log(`╠══════════════════════════════════════════════════════════╣`);
  console.log(`║ Período: ${sinceDate.toISOString().split('T')[0]} → ahora`);
  console.log(`║ Total alertas encontradas: ${allAlerts.length}`);
  console.log(`╚══════════════════════════════════════════════════════════╝\n`);

  if (allAlerts.length === 0) {
    console.log('⚠️  No se encontraron alertas en el período. Revisa si el bot está corriendo.');
    process.exit(0);
  }

  // ────────────────────────────────────────────────────────────
  // 2. Breakdown by alert type
  // ────────────────────────────────────────────────────────────
  const byType: Record<string, number> = {};
  for (const a of allAlerts) {
    byType[a.alertType] = (byType[a.alertType] || 0) + 1;
  }
  console.log('📊 DISTRIBUCIÓN POR TIPO DE ALERTA:');
  for (const [type, count] of Object.entries(byType)) {
    console.log(`   ${type}: ${count}`);
  }
  console.log('');

  // ────────────────────────────────────────────────────────────
  // 3. Detailed analysis: age at alert, trades, MC, risk breakdown
  // ────────────────────────────────────────────────────────────
  console.log('═══════════════════════════════════════════════════════════');
  console.log('📋 ANÁLISIS DETALLADO DE CADA ALERTA');
  console.log('═══════════════════════════════════════════════════════════\n');

  const results: any[] = [];
  
  for (let i = 0; i < allAlerts.length; i++) {
    const alert = allAlerts[i];
    const token = await Token.findOne({ mint: alert.tokenMint }).lean();
    
    if (!token) {
      console.log(`[${i+1}/${allAlerts.length}] ❓ Alerta ${alert._id} — Token NO ENCONTRADO (mint: ${alert.tokenMint})`);
      continue;
    }

    // Age at alert
    const alertTime = new Date(alert.createdAt).getTime();
    const firstSeenTime = new Date(token.firstSeenAt).getTime();
    const ageSeconds = (alertTime - firstSeenTime) / 1000;

    // Trade count
    const tradeCount = await Trade.countDocuments({ mint: alert.tokenMint });
    
    // Unique buyers
    const totalBuyers = await Trade.distinct('wallet', { mint: alert.tokenMint, side: 'buy' });
    const uniqueBuyers = totalBuyers.length;

    // Current market data
    const currentMc = token.marketcap || 0;
    const currentLiq = token.liquidity || 0;

    // Status
    const status = token.status || 'unknown';
    const isDead = status === 'dead_early' || status === 'rugged' || status === 'dead';
    const isGraduated = status === 'graduated';
    
    // Risk breakdown
    const bd = token.riskBreakdown || {};
    
    // ROI data if available from DecisionTrace
    let roi24h: number | null = null;
    try {
      const trace = await DecisionTrace.findOne({ token: alert.tokenMint }).lean();
      if (trace) {
        roi24h = trace.roi24h ?? null;
      }
    } catch (e: any) {}

    // Determine outcome
    let outcome = '⏳ PENDIENTE';
    let outcomeEmoji = '⏳';
    if (isDead || (bd.instantDumps && bd.instantDumps > 0.5)) {
      outcome = '💀 MUERTO / RUG';
      outcomeEmoji = '💀';
    } else if (isGraduated) {
      outcome = '🎓 GRADUADO';
      outcomeEmoji = '🎓';
    } else if (currentMc > 30000) {
      outcome = '✅ VIVO (MC>30k)';
      outcomeEmoji = '✅';
    } else if (currentMc > 10000) {
      outcome = '🟡 DÉBIL (MC 10-30k)';
      outcomeEmoji = '🟡';
    } else if (currentMc > 0) {
      outcome = '🔴 MUY DÉBIL (MC<10k)';
      outcomeEmoji = '🔴';
    } else {
      outcome = '⚫ SIN DATOS';
      outcomeEmoji = '⚫';
    }

    const row = {
      symbol: token.symbol || '???',
      mint: alert.tokenMint.slice(0, 8) + '...',
      age: Math.round(ageSeconds) + 's',
      type: alert.alertType,
      trades: tradeCount,
      buyers: uniqueBuyers,
      mc: currentMc > 0 ? '$' + (currentMc / 1000).toFixed(1) + 'k' : '$0',
      liq: currentLiq > 0 ? '$' + (currentLiq / 1000).toFixed(1) + 'k' : '$0',
      status: status,
      bundledSupply: ((bd.bundledSupply || 0) * 100).toFixed(1) + '%',
      sniperAct: ((bd.sniperOnlyActivity || 0) * 100).toFixed(0) + '%',
      fakeMom: ((bd.fakeMomentum || 0) * 100).toFixed(0) + '%',
      roi24h: roi24h !== null ? (roi24h >= 0 ? '+' : '') + roi24h.toFixed(1) + '%' : 'N/D',
      outcome
    };
    results.push(row);

    console.log(`[${i+1}/${allAlerts.length}] ${outcomeEmoji} ${row.symbol} | ${row.type} | ${row.age} | ${row.trades} trades | ${row.buyers} buyers | MC: ${row.mc} | Liq: ${row.liq} | Status: ${row.status}`);
    console.log(`      bundled:${row.bundledSupply} sniper:${row.sniperAct} fakeMom:${row.fakeMom} | ROI 24h: ${row.roi24h}`);
    console.log(`      Mint: ${alert.tokenMint}`);
    console.log('');
  }

  // ────────────────────────────────────────────────────────────
  // 4. Summary statistics
  // ────────────────────────────────────────────────────────────
  console.log('═══════════════════════════════════════════════════════════');
  console.log('📊 ESTADÍSTICAS FINALES');
  console.log('═══════════════════════════════════════════════════════════\n');

  const total = results.length;
  const dead = results.filter(r => r.outcome.includes('MUERTO')).length;
  const graduated = results.filter(r => r.outcome.includes('GRADUADO')).length;
  const alive = results.filter(r => r.outcome.includes('VIVO')).length;
  const weak = results.filter(r => r.outcome.includes('DÉBIL')).length;
  const pending = results.filter(r => r.outcome.includes('PENDIENTE')).length;

  console.log(`Total señales emitidas: ${total}`);
  console.log(`  🎓 Graduados:        ${graduated} (${(graduated/total*100).toFixed(1)}%)`);
  console.log(`  ✅ Vivos (MC>30k):   ${alive} (${(alive/total*100).toFixed(1)}%)`);
  console.log(`  🟡 Débiles (10-30k): ${weak} (${(weak/total*100).toFixed(1)}%)`);
  console.log(`  ⏳ Pendientes:       ${pending} (${(pending/total*100).toFixed(1)}%)`);
  console.log(`  💀 Muertos/Rug:      ${dead} (${(dead/total*100).toFixed(1)}%)`);
  console.log('');

  const successRate = ((graduated + alive) / total * 100);
  console.log(`🎯 TASA DE ÉXITO (graduados + vivos): ${successRate.toFixed(1)}%`);
  console.log(`💀 TASA DE MUERTE: ${(dead/total*100).toFixed(1)}%`);
  console.log('');

  // Avg age at alert
  const ages = results.map(r => parseInt(r.age));
  const avgAge = ages.reduce((a,b) => a+b, 0) / ages.length;
  console.log(`⏱️  Edad promedio al alerta: ${avgAge.toFixed(0)}s`);
  console.log(`   Rango: ${Math.min(...ages)}s - ${Math.max(...ages)}s`);
  console.log('');

  // Avg trades
  const tradeCounts = results.map(r => r.trades);
  const avgTrades = tradeCounts.reduce((a,b) => a+b, 0) / tradeCounts.length;
  console.log(`📈 Trades promedio: ${avgTrades.toFixed(0)} (rango: ${Math.min(...tradeCounts)}-${Math.max(...tradeCounts)})`);
  console.log('');

  // Avg unique buyers
  const buyerCounts = results.map(r => r.buyers);
  const avgBuyers = buyerCounts.reduce((a,b) => a+b, 0) / buyerCounts.length;
  console.log(`👥 Compradores únicos promedio: ${avgBuyers.toFixed(0)} (rango: ${Math.min(...buyerCounts)}-${Math.max(...buyerCounts)})`);
  console.log('');

  // Worst performing
  console.log('🔴 PEORES SEÑALES (menor MC actual):');
  const sortedByMc = [...results].sort((a, b) => {
    const mcA = parseFloat(a.mc.replace(/[\$,k]/g, '')) * (a.mc.includes('k') ? 1000 : 1);
    const mcB = parseFloat(b.mc.replace(/[\$,k]/g, '')) * (b.mc.includes('k') ? 1000 : 1);
    return mcA - mcB;
  });
  for (const r of sortedByMc.slice(0, 3)) {
    console.log(`   ${r.symbol} — MC: ${r.mc} | ${r.outcome} | ${r.age} | ${r.trades} trades | ${r.buyers} buyers`);
  }

  console.log('');

  // Best performing
  console.log('🟢 MEJORES SEÑALES (mayor MC actual):');
  const sortedByMcDesc = [...results].sort((a, b) => {
    const mcA = parseFloat(a.mc.replace(/[\$,k]/g, '')) * (a.mc.includes('k') ? 1000 : 1);
    const mcB = parseFloat(b.mc.replace(/[\$,k]/g, '')) * (b.mc.includes('k') ? 1000 : 1);
    return mcB - mcA;
  });
  for (const r of sortedByMcDesc.slice(0, 3)) {
    console.log(`   ${r.symbol} — MC: ${r.mc} | ${r.outcome} | ${r.age} | ${r.trades} trades | ${r.buyers} buyers`);
  }

  console.log('\n═══ FIN DEL REPORTE ═══\n');

  process.exit(0);
}

run().catch(err => { console.error(err); process.exit(1); });
