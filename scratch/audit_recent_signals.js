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
  // 1. Get ALL alerts (more data = better stats)
  // ────────────────────────────────────────────────────────────
  const allAlerts = await Alert.find({ 
    alertType: { $ne: 'shadow_early_alpha' }
  }).sort({ createdAt: -1 }).limit(30).lean();

  console.log(`\n╔══════════════════════════════════════════════════════════╗`);
  console.log(`║    AUDITORÍA DE SEÑALES (últimas ${allAlerts.length} alertas)        ║`);
  console.log(`╚══════════════════════════════════════════════════════════╝\n`);

  // Also get count of organic_momentum alerts
  const omCount = await Alert.countDocuments({ alertType: 'organic_momentum' });
  const seCount = await Alert.countDocuments({ alertType: 'safe_early' });
  const hcCount = await Alert.countDocuments({ alertType: 'high_conviction' });
  const eaCount = await Alert.countDocuments({ alertType: 'early_alpha' });
  
  if (allAlerts.length === 0) {
    console.log('⚠️  No se encontraron alertas. Revisa si el bot está corriendo.');
    process.exit(0);
  }

  // ────────────────────────────────────────────────────────────
  // 2. Breakdown by alert type
  // ────────────────────────────────────────────────────────────
  const byType = {};
  for (const a of allAlerts) {
    byType[a.alertType] = (byType[a.alertType] || 0) + 1;
  }
  console.log('📊 DISTRIBUCIÓN POR TIPO DE ALERTA (total DB):');
  console.log(`   safe_early:        ${seCount}`);
  console.log(`   organic_momentum:  ${omCount}`);
  console.log(`   high_conviction:   ${hcCount}`);
  console.log(`   early_alpha:       ${eaCount}`);
  console.log('');

  // ────────────────────────────────────────────────────────────
  // 3. Detailed analysis
  // ────────────────────────────────────────────────────────────
  console.log('═══════════════════════════════════════════════════════════');
  console.log('📋 ANÁLISIS DETALLADO DE CADA ALERTA');
  console.log('═══════════════════════════════════════════════════════════\n');

  const results = [];
  
  for (let i = 0; i < allAlerts.length; i++) {
    const alert = allAlerts[i];
    const token = await Token.findOne({ mint: alert.tokenMint }).lean();
    
    if (!token) {
      console.log(`[${i+1}/${allAlerts.length}] ❓ Token NO ENCONTRADO (mint: ${alert.tokenMint})`);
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
    let roi24h = null;
    try {
      const trace = await DecisionTrace.findOne({ token: alert.tokenMint }).lean();
      if (trace) {
        roi24h = trace.roi24h != null ? trace.roi24h : null;
      }
    } catch (e) {}

    // Determine outcome
    let outcome;
    let outcomeEmoji;
    if (isDead || (bd.instantDumps && bd.instantDumps > 0.5)) {
      outcome = 'MUERTO/RUG';
      outcomeEmoji = '💀';
    } else if (isGraduated) {
      outcome = 'GRADUADO';
      outcomeEmoji = '🎓';
    } else if (currentMc > 50000) {
      outcome = 'VIVO(MC>50k)';
      outcomeEmoji = '✅';
    } else if (currentMc > 30000) {
      outcome = 'VIVO(MC>30k)';
      outcomeEmoji = '✅';
    } else if (currentMc > 10000) {
      outcome = 'DEBIL(10-30k)';
      outcomeEmoji = '🟡';
    } else if (currentMc > 0) {
      outcome = 'MUY DEBIL(<10k)';
      outcomeEmoji = '🔴';
    } else {
      outcome = 'SIN DATOS';
      outcomeEmoji = '⚫';
    }

    const mcStr = currentMc > 0 ? '$' + (currentMc / 1000).toFixed(1) + 'k' : '$0';
    const liqStr = currentLiq > 0 ? '$' + (currentLiq / 1000).toFixed(1) + 'k' : '$0';
    const roiStr = roi24h !== null ? (roi24h >= 0 ? '+' : '') + roi24h.toFixed(1) + '%' : 'N/D';

    const row = {
      symbol: token.symbol || '???',
      mint: alert.tokenMint.slice(0, 8) + '...',
      age: Math.round(ageSeconds) + 's',
      type: alert.alertType,
      trades: tradeCount,
      buyers: uniqueBuyers,
      mc: currentMc,
      mcStr: mcStr,
      liqStr: liqStr,
      status: status,
      bundledSupply: ((bd.bundledSupply || 0) * 100).toFixed(1) + '%',
      sniperAct: ((bd.sniperOnlyActivity || 0) * 100).toFixed(0) + '%',
      fakeMom: ((bd.fakeMomentum || 0) * 100).toFixed(0) + '%',
      roi24h: roi24h,
      roiStr: roiStr,
      outcome: outcome,
      emoji: outcomeEmoji
    };
    results.push(row);

    console.log(`[${i+1}/${allAlerts.length}] ${outcomeEmoji} ${row.symbol.padEnd(15)} | ${row.type.padEnd(12)} | ${row.age.padEnd(6)} | ${row.trades.toString().padEnd(5)} trades | ${String(row.buyers).padEnd(5)} buyers | MC: ${mcStr.padEnd(10)} | Liq: ${liqStr.padEnd(10)} | ${status}`);
    console.log(`      ╰─ bundled:${row.bundledSupply} sniper:${row.sniperAct} fakeMom:${row.fakeMom} | ROI 24h: ${roiStr}`);
  }

  // ────────────────────────────────────────────────────────────
  // 4. Summary statistics
  // ────────────────────────────────────────────────────────────
  console.log('\n');
  console.log('═══════════════════════════════════════════════════════════');
  console.log('📊 ESTADÍSTICAS FINALES');
  console.log('═══════════════════════════════════════════════════════════\n');

  if (results.length === 0) {
    console.log('⚠️  No hay resultados para analizar.');
    process.exit(0);
  }

  const total = results.length;
  const dead = results.filter(r => r.outcome.includes('MUERTO')).length;
  const graduated = results.filter(r => r.outcome.includes('GRADUADO')).length;
  const alive = results.filter(r => r.outcome.startsWith('VIVO')).length;
  const weak = results.filter(r => r.outcome.startsWith('DEBIL')).length;
  const veryWeak = results.filter(r => r.outcome.startsWith('MUY DEBIL')).length;
  const noData = results.filter(r => r.outcome.includes('SIN DATOS')).length;

  console.log(`Total señales emitidas: ${total}`);
  console.log(`  🎓 Graduados:               ${graduated} (${(graduated/total*100).toFixed(1)}%)`);
  console.log(`  ✅ Vivos (MC>30k):          ${alive} (${(alive/total*100).toFixed(1)}%)`);
  console.log(`  🟡 Débiles (MC 10-30k):     ${weak} (${(weak/total*100).toFixed(1)}%)`);
  console.log(`  🔴 Muy Débiles (MC<10k):    ${veryWeak} (${(veryWeak/total*100).toFixed(1)}%)`);
  console.log(`  ⚫ Sin datos:               ${noData} (${(noData/total*100).toFixed(1)}%)`);
  console.log(`  💀 Muertos/Rug:             ${dead} (${(dead/total*100).toFixed(1)}%)`);
  console.log('');

  const successRate = ((graduated + alive) / total * 100);
  const atRisk = ((weak + veryWeak) / total * 100);
  console.log(`🎯 TASA DE ÉXITO (graduados + vivos MC>30k): ${successRate.toFixed(1)}%`);
  console.log(`🟡 TASA EN RIESGO (débiles MC 10-30k):      ${weak > 0 ? (weak/total*100).toFixed(1) + '%' : '0%'}`);
  console.log(`🔴 TASA DESPLOME (muy débiles MC<10k):      ${veryWeak > 0 ? (veryWeak/total*100).toFixed(1) + '%' : '0%'}`);
  console.log(`💀 TASA DE MUERTE:                           ${dead > 0 ? (dead/total*100).toFixed(1) + '%' : '0%'}`);
  console.log('');

  // Avg age at alert
  const ages = results.map(r => parseInt(r.age)).filter(a => !isNaN(a));
  if (ages.length > 0) {
    const avgAge = ages.reduce((a,b) => a+b, 0) / ages.length;
    console.log(`⏱️  Edad promedio al alerta: ${avgAge.toFixed(0)}s (rango: ${Math.min(...ages)}s - ${Math.max(...ages)}s)`);
  }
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

  // ROI stats
  const rois = results.filter(r => r.roi24h !== null && r.roi24h !== undefined);
  if (rois.length > 0) {
    const avgRoi = rois.reduce((a,b) => a + b.roi24h, 0) / rois.length;
    console.log(`💰 ROI 24h promedio: ${avgRoi >= 0 ? '+' : ''}${avgRoi.toFixed(1)}% (${rois.length}/${total} tokens con datos)`);
    console.log('');
  }

  // Worst performing
  console.log('🔴 PEORES SEÑALES (menor MC actual):');
  const sortedByMc = [...results].sort((a, b) => a.mc - b.mc);
  for (const r of sortedByMc.slice(0, 5)) {
    console.log(`   ${r.emoji} ${r.symbol.padEnd(15)} MC: ${r.mcStr.padEnd(10)} | ${r.outcome.padEnd(15)} | ${r.age.padEnd(6)} | ${r.trades} trades | ${r.buyers} buyers`);
  }

  console.log('');

  // Best performing
  console.log('🟢 MEJORES SEÑALES (mayor MC actual):');
  const sortedByMcDesc = [...results].sort((a, b) => b.mc - a.mc);
  for (const r of sortedByMcDesc.slice(0, 5)) {
    console.log(`   ${r.emoji} ${r.symbol.padEnd(15)} MC: ${r.mcStr.padEnd(10)} | ${r.outcome.padEnd(15)} | ${r.age.padEnd(6)} | ${r.trades} trades | ${r.buyers} buyers`);
  }

  // ────────────────────────────────────────────────────────────
  // 5. Comparison: safe_early vs organic_momentum outcomes
  // ────────────────────────────────────────────────────────────
  const seResults = results.filter(r => r.type === 'safe_early');
  const omResults = results.filter(r => r.type === 'organic_momentum');
  
  if (omResults.length > 0) {
    console.log('\n📊 COMPARATIVA safe_early vs organic_momentum:');
    const seSuccess = seResults.filter(r => r.outcome.startsWith('VIVO') || r.outcome.includes('GRADUADO')).length;
    const omSuccess = omResults.filter(r => r.outcome.startsWith('VIVO') || r.outcome.includes('GRADUADO')).length;
    console.log(`   safe_early:       ${seSuccess}/${seResults.length} éxito (${(seSuccess/seResults.length*100).toFixed(0)}%)`);
    console.log(`   organic_momentum: ${omSuccess}/${omResults.length} éxito (${omResults.length > 0 ? (omSuccess/omResults.length*100).toFixed(0) : '0'}%)`);
  }

  // ────────────────────────────────────────────────────────────
  // 6. Comparison: before vs after fix (today vs before today)
  // ────────────────────────────────────────────────────────────
  console.log('\n📅 COMPARATIVA HOY vs AYER:');
  const todayStart = new Date('2026-08-01T00:00:00.000Z');
  const yesterdayStart = new Date('2026-07-31T00:00:00.000Z');
  
  const todayAlerts = results.filter(r => {
    const idx = allAlerts.findIndex(a => a.tokenMint && a.tokenMint.startsWith(r.mint));
    if (idx === -1) return false;
    return new Date(allAlerts[idx].createdAt) >= todayStart;
  });
  const yesterdayAlerts = results.filter(r => {
    const idx = allAlerts.findIndex(a => a.tokenMint && a.tokenMint.startsWith(r.mint));
    if (idx === -1) return false;
    const d = new Date(allAlerts[idx].createdAt);
    return d >= yesterdayStart && d < todayStart;
  });

  console.log(`   Hoy (Aug 1):     ${todayAlerts.length} señales`);
  console.log(`   Ayer (Jul 31):   ${yesterdayAlerts.length} señales`);

  console.log('\n═══ FIN DEL REPORTE ═══\n');

  process.exit(0);
}

run().catch(err => { console.error(err); process.exit(1); });
