import mongoose from 'mongoose';
import Alert from './models/Alert';
import DecisionTrace, { TokenOutcome } from './models/DecisionTrace';
import { config } from './shared/config';

async function run() {
  console.log('Connecting to MongoDB...');
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB.\n');

  const queryDate = new Date("2026-07-14T03:36:13Z");
  
  const alertCursor = Alert.find({
    createdAt: { $gte: queryDate },
    $or: [{ engineVersion: 'shadow_v2' }, { engineName: 'shadow_v2' }]
  }).lean().cursor();

  let totalAlerts = 0;
  let shadowAlerts = 0;
  let telegramSent = 0;
  
  let resolved1h = 0;
  let resolved24h = 0;

  const roiDist = {
    rug: 0,
    dump: 0,
    basura: 0,
    normal: 0,
    buena: 0,
    excelente: 0,
    moon: 0
  };

  let totalResolvedForDist = 0;
  let wins = 0;

  const alphaBins = {
    '30_40': { total: 0, wins: 0 },
    '40_50': { total: 0, wins: 0 },
    '50_60': { total: 0, wins: 0 },
    '60_70': { total: 0, wins: 0 }
  };

  const alertMints = new Set<string>();

  for await (const alert of alertCursor) {
    totalAlerts++;
    if (alert.isShadow) shadowAlerts++;
    if (alert.telegramSent) telegramSent++;

    if (alert.roiSnapshots?.roi1h !== undefined) resolved1h++;
    if (alert.roiSnapshots?.roi24h !== undefined) resolved24h++;

    let roi = alert.actualRoi;
    if (roi === undefined || roi === null) {
      roi = alert.roiSnapshots?.roi1h;
    }

    if (roi !== undefined && roi !== null) {
      totalResolvedForDist++;
      
      roi = roi * 100; // Convert to percentage!
      
      if (roi > 0) wins++;

      if (roi < -80) roiDist.rug++;
      else if (roi >= -80 && roi < -40) roiDist.dump++;
      else if (roi >= -40 && roi < 20) roiDist.basura++;
      else if (roi >= 20 && roi < 100) roiDist.normal++;
      else if (roi >= 100 && roi < 300) roiDist.buena++;
      else if (roi >= 300 && roi < 1000) roiDist.excelente++;
      else if (roi >= 1000) roiDist.moon++;

      const alpha = alert.scoreSnapshot?.alphaScore || 0;
      let bin: string | null = null;
      if (alpha >= 30 && alpha < 40) bin = '30_40';
      else if (alpha >= 40 && alpha < 50) bin = '40_50';
      else if (alpha >= 50 && alpha < 60) bin = '50_60';
      else if (alpha >= 60 && alpha < 70) bin = '60_70';

      if (bin) {
        alphaBins[bin as keyof typeof alphaBins].total++;
        if (roi > 0) alphaBins[bin as keyof typeof alphaBins].wins++;
      }
    }

    alertMints.add(alert.tokenMint);
  }

  const mintsArray = Array.from(alertMints);
  let totalTraces = 0;
  let rugOutcomes = 0;
  
  const gatesOverall = { rug: 0, wallet: 0, liquidity: 0, momentum: 0 };
  const gatesRug = { rug: 0, wallet: 0, liquidity: 0, momentum: 0 };

  const batchSize = 1000;
  for (let i = 0; i < mintsArray.length; i += batchSize) {
    const batch = mintsArray.slice(i, i + batchSize);
    const traces = await DecisionTrace.find({ token: { $in: batch } }).lean();
    
    for (const trace of traces) {
      totalTraces++;
      const isRug = trace.finalOutcome === TokenOutcome.RUG || (trace.maxObservedRoi24h !== undefined && trace.maxObservedRoi24h < -0.80);
      if (isRug) rugOutcomes++;

      const bestGates = trace.best?.gates;
      if (bestGates) {
        if (bestGates.rugPassed) { gatesOverall.rug++; if (isRug) gatesRug.rug++; }
        if (bestGates.walletPassed) { gatesOverall.wallet++; if (isRug) gatesRug.wallet++; }
        if (bestGates.liquidityPassed) { gatesOverall.liquidity++; if (isRug) gatesRug.liquidity++; }
        if (bestGates.momentumPassed) { gatesOverall.momentum++; if (isRug) gatesRug.momentum++; }
      }
    }
  }

  console.log('## Reporte de Impacto - Fase 0 y Fase 0.5\n');
  console.log(`**Total de Alertas:** ${totalAlerts}`);
  console.log(`- Shadow (\`isShadow: true\`): ${shadowAlerts}`);
  console.log(`- Telegram (\`telegramSent: true\`): ${telegramSent}`);
  console.log(`- Resueltas a 1h: ${resolved1h} (${totalAlerts ? ((resolved1h/totalAlerts)*100).toFixed(2) : 0}%)`);
  console.log(`- Resueltas a 24h: ${resolved24h} (${totalAlerts ? ((resolved24h/totalAlerts)*100).toFixed(2) : 0}%)\n`);
  
  console.log('### Distribución de ROIs (Señales resueltas)');
  console.log(`Total resueltas consideradas: ${totalResolvedForDist}`);
  console.log(`**Win Rate Real (ROI > 0%):** ${totalResolvedForDist ? ((wins/totalResolvedForDist)*100).toFixed(2) : 0}%\n`);
  
  console.log('| Categoría | Rango de ROI | Cantidad | % sobre resueltas |');
  console.log('|---|---|---|---|');
  console.log(`| 💀 RUG | < -80% | ${roiDist.rug} | ${totalResolvedForDist ? ((roiDist.rug/totalResolvedForDist)*100).toFixed(2) : 0}% |`);
  console.log(`| 📉 DUMP | -80% a -40% | ${roiDist.dump} | ${totalResolvedForDist ? ((roiDist.dump/totalResolvedForDist)*100).toFixed(2) : 0}% |`);
  console.log(`| 🗑️ BASURA | -40% a +20% | ${roiDist.basura} | ${totalResolvedForDist ? ((roiDist.basura/totalResolvedForDist)*100).toFixed(2) : 0}% |`);
  console.log(`| 😐 NORMAL | +20% a +100% | ${roiDist.normal} | ${totalResolvedForDist ? ((roiDist.normal/totalResolvedForDist)*100).toFixed(2) : 0}% |`);
  console.log(`| 🙂 BUENA | +100% a +300% | ${roiDist.buena} | ${totalResolvedForDist ? ((roiDist.buena/totalResolvedForDist)*100).toFixed(2) : 0}% |`);
  console.log(`| 🚀 EXCELENTE | +300% a +1000% | ${roiDist.excelente} | ${totalResolvedForDist ? ((roiDist.excelente/totalResolvedForDist)*100).toFixed(2) : 0}% |`);
  console.log(`| 🌕 MOON | > +1000% | ${roiDist.moon} | ${totalResolvedForDist ? ((roiDist.moon/totalResolvedForDist)*100).toFixed(2) : 0}% |\n`);
  
  console.log('### Calibración (Win Rate por AlphaScore)');
  console.log('| Alpha Score Bin | Total Señales | Win Rate (ROI > 0%) |');
  console.log('|---|---|---|');
  for (const [bin, data] of Object.entries(alphaBins)) {
    const rate = data.total ? ((data.wins/data.total)*100).toFixed(2) : '0.00';
    const label = `[${bin.split('_')[0]}, ${bin.split('_')[1]})`;
    console.log(`| ${label} | ${data.total} | ${rate}% |`);
  }
  console.log('');

  console.log('### Comportamiento de Compuertas (Gate Behavior)');
  console.log(`Total Traces analizados: ${totalTraces}`);
  console.log(`Total de tokens que terminaron en RUG: ${rugOutcomes}`);
  console.log('| Gate | Pass Rate (General) | Pass Rate (Tokens RUG) |');
  console.log('|---|---|---|');
  
  const genRugRate = totalTraces ? ((gatesOverall.rug/totalTraces)*100).toFixed(2) : '0.00';
  const rugRugRate = rugOutcomes ? ((gatesRug.rug/rugOutcomes)*100).toFixed(2) : '0.00';
  console.log(`| rugPassed | ${genRugRate}% | ${rugRugRate}% |`);

  const genWalletRate = totalTraces ? ((gatesOverall.wallet/totalTraces)*100).toFixed(2) : '0.00';
  const rugWalletRate = rugOutcomes ? ((gatesRug.wallet/rugOutcomes)*100).toFixed(2) : '0.00';
  console.log(`| walletPassed | ${genWalletRate}% | ${rugWalletRate}% |`);

  const genLiqRate = totalTraces ? ((gatesOverall.liquidity/totalTraces)*100).toFixed(2) : '0.00';
  const rugLiqRate = rugOutcomes ? ((gatesRug.liquidity/rugOutcomes)*100).toFixed(2) : '0.00';
  console.log(`| liquidityPassed | ${genLiqRate}% | ${rugLiqRate}% |`);

  const genMomRate = totalTraces ? ((gatesOverall.momentum/totalTraces)*100).toFixed(2) : '0.00';
  const rugMomRate = rugOutcomes ? ((gatesRug.momentum/rugOutcomes)*100).toFixed(2) : '0.00';
  console.log(`| momentumPassed | ${genMomRate}% | ${rugMomRate}% |`);
  console.log('');

  process.exit(0);
}

run().catch(console.error);
