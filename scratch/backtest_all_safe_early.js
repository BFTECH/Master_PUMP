const mongoose = require('mongoose');

async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump', { serverSelectionTimeoutMS: 10000 });

  const tokenSchema = new mongoose.Schema({}, { strict: false });
  const Token = mongoose.model('Token', tokenSchema, 'tokens');

  const alertSchema = new mongoose.Schema({}, { strict: false });
  const Alert = mongoose.model('Alert', alertSchema, 'alerts');

  const tradeSchema = new mongoose.Schema({}, { strict: false });
  const Trade = mongoose.model('Trade', tradeSchema, 'trades');

  // ────────────────────────────────────────────────────────────
  // 1. Get ALL safe_early alerts
  // ────────────────────────────────────────────────────────────
  const allAlerts = await Alert.find({ alertType: 'safe_early' }).sort({ createdAt: 1 }).lean();
  console.log(`\n╔══════════════════════════════════════════════════════════════════╗`);
  console.log(`║     BACKTESTING MASIVO — ${allAlerts.length} alertas safe_early          ║`);
  console.log(`╚══════════════════════════════════════════════════════════════════╝\n`);

  if (allAlerts.length === 0) {
    console.log('No alerts found.');
    process.exit(0);
  }

  // ────────────────────────────────────────────────────────────
  // 2. Compute features for each alert at the moment of the alert
  // ────────────────────────────────────────────────────────────
  const results = [];
  let processed = 0;

  for (const alert of allAlerts) {
    processed++;
    const mint = alert.tokenMint;
    const alertTime = new Date(alert.createdAt);

    // Get token
    const token = await Token.findOne({ mint }).lean();
    if (!token) continue;

    // Get trades that happened BEFORE the alert (snapshot at alert time)
    const trades = await Trade.find({ 
      mint, 
      timestamp: { $lte: alertTime }
    }).sort({ timestamp: 1 }).lean();

    if (trades.length === 0) continue;

    // ── Basic counts ──
    const buys = trades.filter(t => t.side === 'buy');
    const sells = trades.filter(t => t.side === 'sell');
    const tradeCount = trades.length;
    const buyCount = buys.length;
    const sellCount = sells.length;

    // ── Unique wallets ──
    const allWallets = new Set(trades.map(t => t.wallet));
    const buyWallets = new Set(buys.map(t => t.wallet));
    const uniqueBuyers = buyWallets.size;
    const uniqueWallets = allWallets.size;

    // ── Volumes ──
    const totalBuyVol = buys.reduce((s, t) => s + (t.amountSol || 0), 0);
    const totalSellVol = sells.reduce((s, t) => s + (t.amountSol || 0), 0);
    const netFlow = totalBuyVol - totalSellVol;

    // ── Buyer diversity ──
    const buyerDiversity = tradeCount > 0 ? uniqueBuyers / tradeCount : 0;

    // ── Sell ratio ──
    const sellRatio = tradeCount > 0 ? sellCount / tradeCount : 0;

    // ── HHI (Herfindahl-Hirschman Index) ──
    const buyerVolumes = {};
    for (const t of buys) {
      buyerVolumes[t.wallet] = (buyerVolumes[t.wallet] || 0) + (t.amountSol || 0);
    }
    let hhi = 1.0; // default: one wallet = max concentration
    if (totalBuyVol > 0 && Object.keys(buyerVolumes).length > 0) {
      hhi = Object.values(buyerVolumes).reduce((sum, vol) => sum + Math.pow(vol / totalBuyVol, 2), 0);
    }

    // ── Creator sells ──
    const creator = token.creator || '';
    const creatorSells = sells.filter(t => t.wallet === creator);
    const creatorSellCount = creatorSells.length;
    const creatorSellVol = creatorSells.reduce((s, t) => s + (t.amountSol || 0), 0);

    // First creator sell timing
    let firstCreatorSellSec = null;
    if (creatorSells.length > 0 && trades.length > 0) {
      const firstTradeTime = new Date(trades[0].timestamp).getTime();
      firstCreatorSellSec = (new Date(creatorSells[0].timestamp).getTime() - firstTradeTime) / 1000;
    }

    // ── Max single buy ──
    const maxBuy = buys.length > 0 ? Math.max(...buys.map(t => t.amountSol || 0)) : 0;

    // ── Top buyer concentration ──
    const sortedBuyers = Object.entries(buyerVolumes).sort((a, b) => b[1] - a[1]);
    const top1Share = sortedBuyers.length > 0 ? sortedBuyers[0][1] / totalBuyVol : 1;
    const top3Share = sortedBuyers.length >= 3 
      ? sortedBuyers.slice(0, 3).reduce((s, [, v]) => s + v, 0) / totalBuyVol 
      : 1;

    // ── Outcome ──
    const status = token.status || 'unknown';
    const currentMc = token.marketcap || 0;
    const isGraduated = status === 'graduated';
    const isDead = status === 'dead_early' || status === 'rugged' || status === 'dead';
    
    let outcome = 'UNKNOWN';
    let isWinner = false;
    if (isGraduated && currentMc > 30000) {
      outcome = 'GRADUATED_WIN';
      isWinner = true;
    } else if (isGraduated) {
      outcome = 'GRADUATED_DUMP';
    } else if (isDead) {
      outcome = 'DEAD';
    } else if (currentMc > 30000) {
      outcome = 'ALIVE';
      isWinner = true;
    } else if (currentMc > 0) {
      outcome = 'WEAK';
    }

    // ── Age at alert ──
    const ageSec = token.firstSeenAt 
      ? (alertTime.getTime() - new Date(token.firstSeenAt).getTime()) / 1000 
      : 0;

    // ── Risk breakdown ──
    const bd = token.riskBreakdown || {};

    results.push({
      symbol: token.symbol || '???',
      mint: mint.slice(0, 10),
      ageSec,
      tradeCount,
      buyCount,
      sellCount,
      uniqueBuyers,
      uniqueWallets,
      totalBuyVol,
      totalSellVol,
      netFlow,
      hhi,
      buyerDiversity,
      sellRatio,
      creatorSellCount,
      creatorSellVol,
      firstCreatorSellSec,
      maxBuy,
      top1Share,
      top3Share,
      outcome,
      isWinner,
      status,
      mc: currentMc,
      liq: token.liquidity || 0,
      bundledSupply: bd.bundledSupply || 0,
      sniperOnlyActivity: bd.sniperOnlyActivity || 0,
      washTrading: bd.washTrading || 0,
      instantDumps: bd.instantDumps || 0,
    });

    if (processed % 10 === 0 || processed === allAlerts.length) {
      process.stdout.write(`\r   Procesando: ${processed}/${allAlerts.length}...`);
    }
  }
  console.log(`\n   ✅ ${results.length} alertas analizadas con éxito.\n`);

  // ────────────────────────────────────────────────────────────
  // 3. STATISTICAL ANALYSIS
  // ────────────────────────────────────────────────────────────
  const winners = results.filter(r => r.isWinner);
  const losers = results.filter(r => !r.isWinner);

  console.log(`${'═'.repeat(70)}`);
  console.log(`📊 DISTRIBUCIÓN DE OUTCOMES`);
  console.log(`${'═'.repeat(70)}`);
  const outcomeCounts = {};
  for (const r of results) {
    outcomeCounts[r.outcome] = (outcomeCounts[r.outcome] || 0) + 1;
  }
  for (const [outcome, count] of Object.entries(outcomeCounts)) {
    const pct = (count / results.length * 100).toFixed(1);
    console.log(`   ${outcome.padEnd(22)}: ${count} (${pct}%)`);
  }
  console.log(`\n   🏆 Total WINNERS: ${winners.length} (${(winners.length/results.length*100).toFixed(1)}%)`);
  console.log(`   💀 Total LOSERS:  ${losers.length} (${(losers.length/results.length*100).toFixed(1)}%)`);

  // ────────────────────────────────────────────────────────────
  // 4. FEATURE DISTRIBUTIONS (winners vs losers)
  // ────────────────────────────────────────────────────────────
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`📊 ANÁLISIS DE FEATURES — WINNERS vs LOSERS`);
  console.log(`${'═'.repeat(70)}`);

  function percentile(arr, p) {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.floor(sorted.length * p / 100);
    return sorted[Math.min(idx, sorted.length - 1)];
  }

  function stats(label, arrW, arrL, fmt) {
    const all = [...arrW, ...arrL];
    console.log(`\n   ┌─ ${label} ─────────────────────────────────────────────┐`);
    console.log(`   │              WINNERS (${arrW.length})        LOSERS (${arrL.length})         ALL (${all.length})`);
    console.log(`   │ Min:         ${fmt(percentile(arrW, 0)).padEnd(14)}  ${fmt(percentile(arrL, 0)).padEnd(16)}  ${fmt(percentile(all, 0))}`);
    console.log(`   │ P10:         ${fmt(percentile(arrW, 10)).padEnd(14)}  ${fmt(percentile(arrL, 10)).padEnd(16)}  ${fmt(percentile(all, 10))}`);
    console.log(`   │ P25:         ${fmt(percentile(arrW, 25)).padEnd(14)}  ${fmt(percentile(arrL, 25)).padEnd(16)}  ${fmt(percentile(all, 25))}`);
    console.log(`   │ Median:      ${fmt(percentile(arrW, 50)).padEnd(14)}  ${fmt(percentile(arrL, 50)).padEnd(16)}  ${fmt(percentile(all, 50))}`);
    console.log(`   │ P75:         ${fmt(percentile(arrW, 75)).padEnd(14)}  ${fmt(percentile(arrL, 75)).padEnd(16)}  ${fmt(percentile(all, 75))}`);
    console.log(`   │ P90:         ${fmt(percentile(arrW, 90)).padEnd(14)}  ${fmt(percentile(arrL, 90)).padEnd(16)}  ${fmt(percentile(all, 90))}`);
    console.log(`   │ Max:         ${fmt(percentile(arrW, 100)).padEnd(14)}  ${fmt(percentile(arrL, 100)).padEnd(16)}  ${fmt(percentile(all, 100))}`);
    const meanW = arrW.length > 0 ? arrW.reduce((a,b)=>a+b,0)/arrW.length : 0;
    const meanL = arrL.length > 0 ? arrL.reduce((a,b)=>a+b,0)/arrL.length : 0;
    const meanAll = all.length > 0 ? all.reduce((a,b)=>a+b,0)/all.length : 0;
    console.log(`   │ Mean:        ${fmt(meanW).padEnd(14)}  ${fmt(meanL).padEnd(16)}  ${fmt(meanAll)}`);
    console.log(`   └─────────────────────────────────────────────────────────┘`);
  }

  const wHHI = winners.map(r => r.hhi);
  const lHHI = losers.map(r => r.hhi);
  stats('HHI (buyer concentration)', wHHI, lHHI, v => v.toFixed(4));

  const wSellRatio = winners.map(r => r.sellRatio);
  const lSellRatio = losers.map(r => r.sellRatio);
  stats('Sell Ratio (sells/trades)', wSellRatio, lSellRatio, v => (v*100).toFixed(1) + '%');

  const wNetFlow = winners.map(r => r.netFlow);
  const lNetFlow = losers.map(r => r.netFlow);
  stats('Net Flow (SOL)', wNetFlow, lNetFlow, v => v.toFixed(2));

  const wDiversity = winners.map(r => r.buyerDiversity);
  const lDiversity = losers.map(r => r.buyerDiversity);
  stats('Buyer Diversity (buyers/trades)', wDiversity, lDiversity, v => v.toFixed(3));

  const wCreatorSells = winners.map(r => r.creatorSellCount);
  const lCreatorSells = losers.map(r => r.creatorSellCount);
  stats('Creator Sell Count', wCreatorSells, lCreatorSells, v => String(Math.round(v)));

  const wMaxBuy = winners.map(r => r.maxBuy);
  const lMaxBuy = losers.map(r => r.maxBuy);
  stats('Max Single Buy (SOL)', wMaxBuy, lMaxBuy, v => v.toFixed(3));

  const wTop1 = winners.map(r => r.top1Share);
  const lTop1 = losers.map(r => r.top1Share);
  stats('Top 1 Buyer Share', wTop1, lTop1, v => (v*100).toFixed(1) + '%');

  const wBuyerCount = winners.map(r => r.uniqueBuyers);
  const lBuyerCount = losers.map(r => r.uniqueBuyers);
  stats('Unique Buyers', wBuyerCount, lBuyerCount, v => String(Math.round(v)));

  const wTradeCount = winners.map(r => r.tradeCount);
  const lTradeCount = losers.map(r => r.tradeCount);
  stats('Trade Count', wTradeCount, lTradeCount, v => String(Math.round(v)));

  const wBundled = winners.map(r => r.bundledSupply);
  const lBundled = losers.map(r => r.bundledSupply);
  stats('Bundled Supply', wBundled, lBundled, v => (v*100).toFixed(2) + '%');

  // ────────────────────────────────────────────────────────────
  // 5. THRESHOLD OPTIMIZATION
  // ────────────────────────────────────────────────────────────
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`🎯 OPTIMIZACIÓN DE UMBRALES`);
  console.log(`${'═'.repeat(70)}`);

  function testThreshold(label, getValue, thresholds, reverse) {
    console.log(`\n   ┌─ ${label} ───────────────────────────────────────────────┐`);
    console.log(`   │  Threshold  │  Pass (W)  │  Pass (L)  │  Win Rate   │  Lost Winners │`);
    console.log(`   │─────────────┼────────────┼────────────┼─────────────┼───────────────│`);
    
    let best = { threshold: 0, winRate: 0, passW: 0, passL: 0, lostW: 0 };
    
    for (const t of thresholds) {
      const passW = winners.filter(r => reverse ? getValue(r) <= t : getValue(r) >= t).length;
      const passL = losers.filter(r => reverse ? getValue(r) <= t : getValue(r) >= t).length;
      const totalPass = passW + passL;
      const winRate = totalPass > 0 ? (passW / totalPass * 100) : 0;
      const lostW = winners.length - passW;
      
      const marker = winRate > best.winRate || (winRate === best.winRate && lostW < best.lostW) ? ' ★' : '';
      if (marker) best = { threshold: t, winRate, passW, passL, lostW };
      
      console.log(`   │  ${String(t).padEnd(10)}  │  ${String(passW).padEnd(8)}  │  ${String(passL).padEnd(8)}  │  ${winRate.toFixed(1).padEnd(9)}%  │  ${String(lostW).padEnd(11)}  │${marker}`);
    }
    
    console.log(`   │─────────────┴────────────┴────────────┴─────────────┴───────────────│`);
    console.log(`   │  🏆 BEST: ${best.threshold} → ${best.winRate.toFixed(1)}% win rate, ${best.passW}/${winners.length} winners saved, ${best.lostW} lost`);
    console.log(`   └──────────────────────────────────────────────────────────────────────┘`);
  }

  // HHI: lower is better (more distributed)
  testThreshold('HHI (lower=better)', r => r.hhi, [0.05, 0.08, 0.10, 0.12, 0.15, 0.20, 0.25, 0.30, 0.50, 0.80], true);

  // Sell ratio: lower is better
  testThreshold('Sell Ratio % (lower=better)', r => r.sellRatio, [0, 0.05, 0.10, 0.15, 0.20, 0.25, 0.30, 0.40, 0.50], true);

  // Buyer diversity: higher is better
  testThreshold('Buyer Diversity (higher=better)', r => r.buyerDiversity, [0.3, 0.4, 0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95], false);

  // Unique buyers: higher is better
  testThreshold('Unique Buyers (higher=better)', r => r.uniqueBuyers, [3, 5, 8, 10, 12, 15, 20, 25, 30], false);

  // Net flow: higher is better
  testThreshold('Net Flow SOL (higher=better)', r => r.netFlow, [0, 0.5, 1.0, 1.5, 2.0, 3.0, 5.0, 8.0], false);

  // Creator sells: must be 0
  testThreshold('Creator Sells = 0 (absolute)', r => r.creatorSellCount, [0], true);

  // Top 1 buyer share: lower is better
  testThreshold('Top 1 Buyer Share % (lower=better)', r => r.top1Share, [0.10, 0.15, 0.20, 0.25, 0.30, 0.40, 0.50], true);

  // ────────────────────────────────────────────────────────────
  // 6. COMBINED THRESHOLD ANALYSIS
  // ────────────────────────────────────────────────────────────
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`🔬 ANÁLISIS DE COMBINACIONES DE UMBRALES`);
  console.log(`${'═'.repeat(70)}`);

  const combos = [
    { name: 'HHI<0.15 + sellRatio<0.10', fn: r => r.hhi < 0.15 && r.sellRatio < 0.10 },
    { name: 'HHI<0.15 + sellRatio<0.15', fn: r => r.hhi < 0.15 && r.sellRatio < 0.15 },
    { name: 'HHI<0.15 + buyers>=10', fn: r => r.hhi < 0.15 && r.uniqueBuyers >= 10 },
    { name: 'HHI<0.12 + sellRatio=0', fn: r => r.hhi < 0.12 && r.sellRatio === 0 },
    { name: 'HHI<0.15 + sellRatio=0', fn: r => r.hhi < 0.15 && r.sellRatio === 0 },
    { name: 'HHI<0.15 + sellRatio<0.10 + creatorSells=0', fn: r => r.hhi < 0.15 && r.sellRatio < 0.10 && r.creatorSellCount === 0 },
    { name: 'HHI<0.15 + sellRatio<0.10 + netFlow>1.0', fn: r => r.hhi < 0.15 && r.sellRatio < 0.10 && r.netFlow > 1.0 },
    { name: 'diversity>0.7 + sellRatio<0.10', fn: r => r.buyerDiversity > 0.7 && r.sellRatio < 0.10 },
    { name: 'diversity>0.7 + HHI<0.15 + sellRatio=0', fn: r => r.buyerDiversity > 0.7 && r.hhi < 0.15 && r.sellRatio === 0 },
  ];

  console.log(`   ┌─ Combo                                                    ─┬─ Pass W ─┬─ Pass L ─┬─ Win Rate ─┬─ Lost W ─┐`);

  let bestCombo = null;
  for (const combo of combos) {
    const passW = winners.filter(combo.fn).length;
    const passL = losers.filter(combo.fn).length;
    const totalPass = passW + passL;
    const winRate = totalPass > 0 ? (passW / totalPass * 100) : 0;
    const lostW = winners.length - passW;
    
    if (!bestCombo || winRate > bestCombo.winRate || (winRate === bestCombo.winRate && lostW < bestCombo.lostW)) {
      bestCombo = { ...combo, passW, passL, winRate, lostW };
    }
    
    console.log(`   │ ${combo.name.padEnd(58)} │ ${String(passW).padEnd(7)} │ ${String(passL).padEnd(7)} │ ${winRate.toFixed(1).padEnd(9)}% │ ${String(lostW).padEnd(7)} │`);
  }
  console.log(`   └──────────────────────────────────────────────────────────┴─────────┴─────────┴───────────┴─────────┘`);

  console.log(`\n   🏆 MEJOR COMBO: ${bestCombo.name}`);
  console.log(`      Win Rate: ${bestCombo.winRate.toFixed(1)}% | Winners: ${bestCombo.passW}/${winners.length} | Losers filtered: ${losers.length - bestCombo.passL}/${losers.length} | Winners lost: ${bestCombo.lostW}`);

  // ────────────────────────────────────────────────────────────
  // 7. LIST ALL WINNERS AND THEIR FEATURES
  // ────────────────────────────────────────────────────────────
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`🏆 LISTA DE WINNERS (${winners.length} tokens)`);
  console.log(`${'═'.repeat(70)}`);
  console.log(`   Symbol          MC          HHI     Sell%  Buyers  NetFlow  Diversity  CreatorSells`);
  console.log(`   ─────────────   ──────────  ──────  ─────  ──────  ───────  ─────────  ────────────`);

  const sortedWinners = [...winners].sort((a, b) => b.mc - a.mc);
  for (const w of sortedWinners) {
    console.log(`   ${w.symbol.padEnd(15)} $${(w.mc/1000).toFixed(1).padEnd(8)}k  ${w.hhi.toFixed(4).padEnd(7)} ${(w.sellRatio*100).toFixed(0).padEnd(5)}% ${String(w.uniqueBuyers).padEnd(6)} ${w.netFlow.toFixed(2).padEnd(7)}  ${w.buyerDiversity.toFixed(3).padEnd(9)}  ${w.creatorSellCount}`);
  }

  // ────────────────────────────────────────────────────────────
  // 8. SCATTER DATA: HHI vs SellRatio for all tokens
  // ────────────────────────────────────────────────────────────
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`📈 SCATTER: HHI vs Sell Ratio (★ = winner, · = loser)`);
  console.log(`${'═'.repeat(70)}`);
  console.log(`   HHI →    0.0    0.2    0.4    0.6    0.8    1.0`);
  console.log(`   Sell% ↓`);

  for (let sellPct = 100; sellPct >= 0; sellPct -= 5) {
    const row = results.filter(r => {
      const s = Math.round(r.sellRatio * 100);
      return s >= sellPct - 2 && s < sellPct + 3;
    });
    if (row.length === 0 && sellPct > 20) continue;
    
    let line = `   ${String(sellPct).padStart(3)}% │`;
    for (let h = 0; h <= 10; h++) {
      const hVal = h / 10;
      const matches = row.filter(r => r.hhi >= hVal - 0.05 && r.hhi < hVal + 0.05);
      if (matches.length > 0) {
        const hasWinner = matches.some(r => r.isWinner);
        line += hasWinner ? '★' : '·';
      } else {
        line += ' ';
      }
    }
    if (row.length > 0) console.log(line);
  }
  console.log(`       └────────┴────────┴────────┴────────┴────────┴`);
  console.log(`       0.0     0.2     0.4     0.6     0.8     1.0`);
  
  // Mark the sweet spot
  console.log(`\n   🔍 SWEET SPOT: HHI < 0.15 AND Sell Ratio < 10%`);

  console.log(`\n═══ FIN DEL BACKTESTING ═══\n`);
  process.exit(0);
}

run().catch(err => { console.error(err); process.exit(1); });
