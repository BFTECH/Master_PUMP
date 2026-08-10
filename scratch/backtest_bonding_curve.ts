/**
 * backtest_bonding_curve.ts
 * 
 * Analiza tokens de Pump.fun que alcanzaron >= 60% de la bonding curve (~$45K MC)
 * y mide: tasa de graduación, ROI post-migración, velocidad del dump.
 * 
 * RAM-efficient: procesa en batches de 100, sin cargar colecciones enteras.
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

const BONDING_CURVE_FULL = 75_000;   // USD — MC aproximado al 100% de la curva
const CURVE_60_PCT = 45_000;         // USD — 60% de la curva
const CURVE_80_PCT = 60_000;         // USD — 80% (para análisis de near-misses)
const BATCH_SIZE = 200;

interface TokenDoc {
  mint: string;
  symbol: string;
  status: string;
  marketcap: number;
  liquidity: number;
  holderCount: number;
  firstSeenAt: Date;
  graduatedAt?: Date;
  metrics: Array<{
    timestamp: Date;
    marketcap: number;
    liquidity: number;
    holders: number;
    buyCount: number;
    sellCount: number;
    volume: number;
  }>;
  riskBreakdown?: {
    buyerHHI?: number;
    creatorSells?: number;
    bundledSupply?: number;
    recycledDeployer?: number;
  };
}

async function main() {
  await mongoose.connect(process.env.MONGO_URI!, {
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
  });
  const db = mongoose.connection.db!;
  const tokens = db.collection<TokenDoc>('tokens');

  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  console.log('════════════════════════════════════════════════════════════════');
  console.log('  BACKTEST: Bonding Curve 60% → Graduación (últimos 7 días)');
  console.log('════════════════════════════════════════════════════════════════');
  console.log('');

  // ── Paso 1: Contar tokens de Pump.fun con métricas ─────────────────
  const totalPumpfun = await tokens.countDocuments({
    source: 'pumpportal',
    firstSeenAt: { $gte: sevenDaysAgo },
  }).catch(() => 0);
  
  console.log(`📊 Tokens Pump.fun en 7 días: ${totalPumpfun.toLocaleString()}`);
  console.log('');

  // ── Paso 2: Encontrar tokens que cruzaron 60% de la curva ─────────
  // Usamos el marketcap top-level (actualizado por MetricsCollector en cada snapshot)
  console.log('🔍 Buscando tokens que alcanzaron >= 60% bonding curve ($45K MC)...');
  
  // Estrategia: primero tokens graduados (indexado), luego tokens con high MC
  const graduatedTokens = await tokens.find({
    source: 'pumpportal',
    firstSeenAt: { $gte: sevenDaysAgo },
    status: 'graduated',
  }, {
    projection: {
      mint: 1, symbol: 1, status: 1, marketcap: 1,
      liquidity: 1, holders: 1, firstSeenAt: 1, graduatedAt: 1,
      metrics: { $slice: -20 },
      'riskBreakdown.buyerHHI': 1,
      'riskBreakdown.creatorSells': 1,
      'riskBreakdown.bundledSupply': 1,
      'riskBreakdown.recycledDeployer': 1,
    },
  }).limit(500).toArray().catch(() => []);

  // También buscamos tokens con MC >= 45K que NO graduaron (para calcular la tasa)
  const highMcTokens = await tokens.find({
    source: 'pumpportal',
    firstSeenAt: { $gte: sevenDaysAgo },
    marketcap: { $gte: CURVE_60_PCT },
    status: { $ne: 'graduated' },
  }, {
    projection: {
      mint: 1, symbol: 1, status: 1, marketcap: 1,
      liquidity: 1, holders: 1, firstSeenAt: 1, graduatedAt: 1,
      metrics: { $slice: -20 },
      'riskBreakdown.buyerHHI': 1,
      'riskBreakdown.creatorSells': 1,
      'riskBreakdown.bundledSupply': 1,
      'riskBreakdown.recycledDeployer': 1,
    },
  }).limit(500).toArray().catch(() => []);

  const reached60 = [...graduatedTokens, ...highMcTokens];

  console.log(`   Encontrados: ${reached60.length} tokens\n`);

  if (reached60.length === 0) {
    console.log('❌ No hay datos suficientes. Posiblemente la colección no tiene métricas con MC > $45K.');
    await mongoose.disconnect();
    return;
  }

  // ── Paso 3: Clasificar cada token ──────────────────────────────────
  let graduated = 0;
  let diedBeforeGrad = 0;
  let stillAlive = 0;
  let unknown = 0;

  const graduates: Array<{
    mint: string;
    symbol: string;
    mcAt60: number;
    mcPeakRaydium: number;
    mcAtDump: number;
    timeToGrad: number;    // segundos desde que alcanzó 60% hasta graduarse
    timeToDump: number;    // segundos desde graduación hasta -20% del peak
    roiMultiple: number;   // peak MC / MC al 60%
    hhi: number;
    creatorSells: number;
  }> = [];

  const nearMisses: Array<{
    mint: string;
    symbol: string;
    mcPeak: number;
    mcFinal: number;
    pctComplete: number;
  }> = [];

  for (const t of reached60) {
    const metrics = t.metrics || [];
    if (metrics.length < 2) { unknown++; continue; }

    // Encontrar el primer snapshot con MC >= $45K
    const first60Idx = metrics.findIndex(m => (m.marketcap || 0) >= CURVE_60_PCT);
    if (first60Idx === -1) { unknown++; continue; }

    const mcAt60 = metrics[first60Idx].marketcap || 0;
    const timeAt60 = new Date(metrics[first60Idx].timestamp).getTime();

    // Encontrar el peak MC alcanzado
    let mcPeak = 0;
    let mcPeakTime = timeAt60;
    for (const m of metrics) {
      if ((m.marketcap || 0) > mcPeak) {
        mcPeak = m.marketcap || 0;
        mcPeakTime = new Date(m.timestamp).getTime();
      }
    }

    const lastMetric = metrics[metrics.length - 1];
    const mcFinal = lastMetric.marketcap || 0;
    const pctComplete = Math.min(100, Math.round((mcPeak / BONDING_CURVE_FULL) * 100));

    if (t.status === 'graduated') {
      graduated++;
      const timeToGrad = t.graduatedAt
        ? Math.round((new Date(t.graduatedAt).getTime() - timeAt60) / 1000)
        : Math.round((mcPeakTime - timeAt60) / 1000);

      // ROI = peak MC / MC al 60% (asumiendo que entramos al 60%)
      const roiMultiple = mcAt60 > 0 ? mcPeak / mcAt60 : 0;

      // Estimar velocidad del dump: buscar el primer snapshot post-peak con MC < peak*0.8
      let timeToDump = Infinity;
      let mcAtDump = mcPeak;
      let pastPeak = false;
      for (const m of metrics) {
        if (!pastPeak && (m.marketcap || 0) >= mcPeak * 0.99) {
          pastPeak = true;
          continue;
        }
        if (pastPeak && (m.marketcap || 0) < mcPeak * 0.8) {
          timeToDump = Math.round((new Date(m.timestamp).getTime() - mcPeakTime) / 1000);
          mcAtDump = m.marketcap || 0;
          break;
        }
      }

      graduates.push({
        mint: t.mint,
        symbol: (t.symbol || '???').trim(),
        mcAt60,
        mcPeakRaydium: mcPeak,
        mcAtDump,
        timeToGrad,
        timeToDump: timeToDump === Infinity ? -1 : timeToDump,
        roiMultiple: Math.round(roiMultiple * 100) / 100,
        hhi: t.riskBreakdown?.buyerHHI ?? 1,
        creatorSells: t.riskBreakdown?.creatorSells ?? -1,
      });
    } else if (t.status === 'dead' || t.status === 'dead_early' || t.status === 'rugged') {
      diedBeforeGrad++;
      if (mcPeak >= CURVE_80_PCT) {
        nearMisses.push({
          mint: t.mint,
          symbol: (t.symbol || '???').trim(),
          mcPeak,
          mcFinal,
          pctComplete,
        });
      }
    } else if (t.status === 'candidate' || t.status === 'promising' || t.status === 'watching') {
      stillAlive++;
    } else {
      unknown++;
    }
  }

  // ── Paso 4: Presentar resultados ───────────────────────────────────
  const total = graduated + diedBeforeGrad + stillAlive + unknown;
  
  console.log('════════════════════════════════════════════════════════════════');
  console.log('  📊 RESULTADOS');
  console.log('════════════════════════════════════════════════════════════════');
  console.log('');
  console.log(`  Tokens que alcanzaron >= $45K MC (60% curva): ${reached60.length}`);
  console.log('');
  console.log(`  🎓 GRADUADOS:             ${graduated}  (${total > 0 ? (graduated/total*100).toFixed(1) : '0'}%)`);
  console.log(`  💀 MUERTOS pre-graduación: ${diedBeforeGrad}  (${total > 0 ? (diedBeforeGrad/total*100).toFixed(1) : '0'}%)`);
  console.log(`  🔵 SIGUEN VIVOS:           ${stillAlive}  (${total > 0 ? (stillAlive/total*100).toFixed(1) : '0'}%)`);
  console.log('');

  // Near-misses (murieron al 80%+)
  if (nearMisses.length > 0) {
    console.log(`  ⚠️  Near-misses (murieron al 80%+ de la curva): ${nearMisses.length}`);
    nearMisses.sort((a, b) => b.pctComplete - a.pctComplete);
    for (let i = 0; i < Math.min(10, nearMisses.length); i++) {
      const nm = nearMisses[i];
      console.log(`     ${nm.symbol.padEnd(12)} MC peak: $${(nm.mcPeak/1000).toFixed(1)}k  (${nm.pctComplete}% de la curva)`);
    }
    console.log('');
  }

  // Graduados — tabla detallada
  if (graduates.length > 0) {
    graduates.sort((a, b) => b.roiMultiple - a.roiMultiple);
    
    console.log('════════════════════════════════════════════════════════════════');
    console.log('  🎓 GRADUADOS — Detalle');
    console.log('════════════════════════════════════════════════════════════════');
    console.log('');
    console.log('  TOKEN         MC@60%   MC PEAK   ROI    HHI   T→Grad  T→Dump');
    console.log('  ─────────────────────────────────────────────────────────────');

    let totalRoi = 0;
    let dumpableCount = 0;  // graduados donde pudiste vender antes del dump

    for (const g of graduates) {
      const roiStr = g.roiMultiple.toFixed(1) + 'x';
      const hhiStr = g.hhi.toFixed(2);
      const gradStr = g.timeToGrad < 60 ? g.timeToGrad + 's' : (g.timeToGrad/60).toFixed(1) + 'm';
      const dumpStr = g.timeToDump < 0 ? 'N/A' : (g.timeToDump < 60 ? g.timeToDump + 's' : (g.timeToDump/60).toFixed(1) + 'm');
      
      const sym = g.symbol.substring(0, 10).padEnd(10);
      const mc60 = ('$' + (g.mcAt60/1000).toFixed(0) + 'k').padStart(8);
      const mcPeak = ('$' + (g.mcPeakRaydium/1000).toFixed(0) + 'k').padStart(8);

      console.log(`  ${sym} ${mc60} ${mcPeak} ${roiStr.padStart(6)} ${hhiStr.padStart(5)} ${gradStr.padStart(6)} ${dumpStr.padStart(7)}`);

      totalRoi += g.roiMultiple;
      if (g.timeToDump > 5) dumpableCount++;  // al menos 5s para vender
    }
    console.log('');

    // Estadísticas agregadas
    const avgRoi = graduates.length > 0 ? totalRoi / graduates.length : 0;
    const roiValues = graduates.map(g => g.roiMultiple).sort((a, b) => a - b);
    const medianRoi = roiValues[Math.floor(roiValues.length / 2)] || 0;
    const winners = graduates.filter(g => g.roiMultiple > 1.0);
    const losers = graduates.filter(g => g.roiMultiple <= 1.0);

    console.log('════════════════════════════════════════════════════════════════');
    console.log('  📈 ESTADÍSTICAS DE GRADUADOS');
    console.log('════════════════════════════════════════════════════════════════');
    console.log('');
    console.log(`  ROI promedio:              ${avgRoi.toFixed(1)}x`);
    console.log(`  ROI mediano:               ${medianRoi.toFixed(1)}x`);
    console.log(`  ROI máximo:                ${Math.max(...roiValues).toFixed(1)}x`);
    console.log(`  ROI mínimo:                ${Math.min(...roiValues).toFixed(1)}x`);
    console.log(`  Win rate (ROI > 1x):       ${graduates.length > 0 ? (winners.length/graduates.length*100).toFixed(1) : '0'}%  (${winners.length}/${graduates.length})`);
    console.log(`  Loss rate (ROI ≤ 1x):      ${graduates.length > 0 ? (losers.length/graduates.length*100).toFixed(1) : '0'}%  (${losers.length}/${graduates.length})`);
    console.log(`  Vendible antes del dump:   ${dumpableCount}/${graduates.length}`);
    console.log('');

    // Distribución de ROI
    console.log('  📊 Distribución de ROI:');
    const buckets = [
      { min: 0, max: 0.5, label: '0-0.5x (ruina)' },
      { min: 0.5, max: 1.0, label: '0.5-1x (pérdida)' },
      { min: 1.0, max: 2.0, label: '1-2x' },
      { min: 2.0, max: 5.0, label: '2-5x' },
      { min: 5.0, max: 10.0, label: '5-10x' },
      { min: 10.0, max: 999, label: '10x+' },
    ];
    for (const b of buckets) {
      const count = graduates.filter(g => g.roiMultiple >= b.min && g.roiMultiple < b.max).length;
      const bar = '█'.repeat(Math.round(count / Math.max(1, graduates.length) * 30));
      console.log(`     ${b.label.padEnd(18)} ${String(count).padStart(3)} ${bar}`);
    }
    console.log('');

    // Top 3 graduados
    console.log('  🏆 Top 3 graduados por ROI:');
    for (let i = 0; i < Math.min(3, graduates.length); i++) {
      const g = graduates[i];
      console.log(`     ${i+1}. ${g.symbol} — ROI: ${g.roiMultiple.toFixed(1)}x | HHI: ${g.hhi.toFixed(2)} | T→Grad: ${g.timeToGrad}s | Dump en: ${g.timeToDump < 0 ? 'N/A' : g.timeToDump + 's'}`);
    }
    console.log('');
  }

  // ── Conclusión ─────────────────────────────────────────────────────
  console.log('════════════════════════════════════════════════════════════════');
  console.log('  💡 CONCLUSIÓN');
  console.log('════════════════════════════════════════════════════════════════');
  console.log('');

  if (graduates.length === 0) {
    console.log('  ❌ Ningún token graduó en la muestra. La estrategia no es viable');
    console.log('     con los datos actuales.');
  } else {
    const gradRate = reached60.length > 0 ? (graduates.length / reached60.length * 100) : 0;
    console.log(`  Tasa de graduación desde 60%: ${gradRate.toFixed(1)}%`);
    console.log(`  De ${reached60.length} tokens que llegaron al 60%, ${graduates.length} graduaron.`);

    if (gradRate < 5) {
      console.log('  ⚠️  Tasa de graduación MUY BAJA. La mayoría de los tokens');
      console.log('     que llegan al 60% NUNCA completan la curva.');
    } else if (gradRate < 20) {
      console.log('  🟡 Tasa de graduación moderada. Podría ser rentable si');
      console.log('     los graduados tienen ROI suficiente para compensar.');
    } else {
      console.log('  🟢 Tasa de graduación alta. La estrategia tiene potencial.');
    }
    console.log('');

    if (graduates.length > 0) {
      const avgRoiFinal = graduates.reduce((s, g) => s + g.roiMultiple, 0) / graduates.length;
      // EV simple: Prob(grad) * AvgROI - Prob(no grad) * 1 (suponemos pérdida total si no gradúa)
      const ev = (gradRate / 100) * avgRoiFinal - (1 - gradRate / 100) * 0.85;
      console.log(`  EV estimado (asumiendo -85% si no gradúa): ${ev.toFixed(2)}x`);
      if (ev > 0) {
        console.log('  ✅ EV POSITIVO — la estrategia podría ser rentable.');
      } else {
        console.log('  ❌ EV NEGATIVO — incluso con el ROI de graduados, las');
        console.log('     pérdidas de los que no gradúan dominan.');
      }
      console.log('');

      const avgHhi = graduates.reduce((s, g) => s + g.hhi, 0) / graduates.length;
      console.log(`  HHI promedio de graduados: ${avgHhi.toFixed(3)}`);
      console.log(`  (Comparar con HHI promedio de no-graduados para ver si HHI predice graduación)`);
    }
  }
  console.log('');

  await mongoose.disconnect();
}

main().catch(e => {
  console.error('FATAL:', e.message);
  process.exit(1);
});
