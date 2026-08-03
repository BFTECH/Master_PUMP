#!/usr/bin/env node
/**
 * 🎯 TWO-GATE SYSTEM — MONITORING DASHBOARD
 * 
 * Compara win rate, HHI, uniqueBuyers, y distribución de gates
 * ANTES vs DESPUÉS del deploy del two-gate system (commit 48c2370).
 * 
 * Modos:
 *   node monitor_two_gate.js          → una sola ejecución
 *   node monitor_two_gate.js --watch  → actualiza cada 5 minutos
 */

const mongoose = require('mongoose');

// ── Config ─────────────────────────────────────────────────────────
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
const REFRESH_SEC = (process.env.REFRESH_SEC && parseInt(process.env.REFRESH_SEC)) || 300;
const TWO_GATE_DEPLOY = new Date('2026-08-01T18:30:00.000Z'); // deploy commit 48c2370

// ── Connect & Models ────────────────────────────────────────────────
async function connect() {
  await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
}

const Token  = mongoose.model('Token',  new mongoose.Schema({}, { strict: false }), 'tokens');
const Alert  = mongoose.model('Alert',  new mongoose.Schema({}, { strict: false }), 'alerts');
const Trade  = mongoose.model('Trade',  new mongoose.Schema({}, { strict: false }), 'trades');

// ── Helpers ─────────────────────────────────────────────────────────
function pad(s, n) { return String(s).padEnd(n); }
function pct(a, b) { return b > 0 ? (a / b * 100).toFixed(1) : '0.0'; }

async function computeFeatures(mint, alertTime, creator) {
  const trades = await Trade.find({ mint, timestamp: { $lte: new Date(alertTime) } }).sort({ timestamp: 1 }).lean();
  if (trades.length === 0) return null;

  const buys  = trades.filter(t => t.side === 'buy');
  const sells = trades.filter(t => t.side === 'sell');
  
  const buyerSet = new Set(buys.map(t => t.wallet));
  const uniqueBuyers = buyerSet.size;
  const sellCount = sells.length;
  const creatorSells = sells.filter(t => creator && t.wallet === creator).length;
  
  // HHI
  const buyerVolumes = {};
  let totalBuyVol = 0;
  for (const t of buys) {
    const vol = t.amountSol || 0;
    buyerVolumes[t.wallet] = (buyerVolumes[t.wallet] || 0) + vol;
    totalBuyVol += vol;
  }
  let hhi = 1.0;
  if (totalBuyVol > 0 && Object.keys(buyerVolumes).length > 0) {
    hhi = Object.values(buyerVolumes).reduce((s, v) => s + Math.pow(v / totalBuyVol, 2), 0);
  }

  const netFlow = totalBuyVol - sells.reduce((s, t) => s + (t.amountSol || 0), 0);
  const diversity = trades.length > 0 ? uniqueBuyers / trades.length : 0;
  
  // Gate classification (inferred from features)
  const isPureOrganic = hhi < 0.15 && sellCount === 0;
  const isActiveOrganic = uniqueBuyers >= 5 && creatorSells === 0;
  const gate = isPureOrganic ? 'PURE' : (isActiveOrganic ? 'ACTIVE' : 'NONE');

  return { trades: trades.length, buys: buys.length, sells: sellCount, uniqueBuyers, creatorSells, hhi, netFlow, diversity, gate, totalBuyVol };
}

function classifyOutcome(token, features) {
  const status = token?.status || 'unknown';
  const mc = token?.marketcap || 0;

  if (status === 'graduated' && mc > 30000) return { emoji: '🏆', label: 'GRAD_WIN', isWin: true };
  if (status === 'graduated')                     return { emoji: '📉', label: 'GRAD_DUMP', isWin: false };
  if (mc > 30000)                                 return { emoji: '✅', label: 'ALIVE', isWin: true };
  if (mc > 10000)                                 return { emoji: '🟡', label: 'WEAK', isWin: false };
  if (mc > 0)                                     return { emoji: '🔴', label: 'DEAD_MC', isWin: false };
  if (status === 'dead_early' || status === 'dead' || status === 'rugged')
                                                  return { emoji: '💀', label: 'DEAD', isWin: false };
  return { emoji: '⏳', label: 'PENDING', isWin: false };
}

// ── Main Dashboard ──────────────────────────────────────────────────
async function runDashboard() {
  await connect();

  const allAlerts = await Alert.find({ alertType: 'safe_early' }).sort({ createdAt: 1 }).lean();
  
  const beforeAlerts = allAlerts.filter(a => new Date(a.createdAt) < TWO_GATE_DEPLOY);
  const afterAlerts  = allAlerts.filter(a => new Date(a.createdAt) >= TWO_GATE_DEPLOY);

  // Process alerts in parallel batches
  async function processAlerts(alerts, label) {
    const rows = [];
    for (const a of alerts) {
      const token = await Token.findOne({ mint: a.tokenMint }).lean();
      if (!token) continue;
      const feat = await computeFeatures(a.tokenMint, a.createdAt, token.creator);
      if (!feat) continue;
      const outcome = classifyOutcome(token, feat);
      rows.push({
        symbol: token.symbol || '???',
        mint: a.tokenMint.slice(0, 8),
        createdAt: a.createdAt,
        ...feat,
        mc: token.marketcap || 0,
        status: token.status,
        outcome,
        telegramSent: a.telegramSent
      });
    }
    return rows;
  }

  const before = await processAlerts(beforeAlerts, 'BEFORE');
  const after  = await processAlerts(afterAlerts, 'AFTER');

  // ── Clear screen ──
  console.clear();
  
  // ── HEADER ──
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`\n╔══════════════════════════════════════════════════════════════════════════════╗`);
  console.log(`║  🎯 TWO-GATE SYSTEM MONITOR  │  ${now} UTC  │  Refresh: ${REFRESH_SEC}s   ║`);
  console.log(`╠══════════════════════════════════════════════════════════════════════════════╣`);
  console.log(`║  Deploy cutoff: ${TWO_GATE_DEPLOY.toISOString().replace('T', ' ').slice(0, 19)} UTC                           ║`);
  console.log(`╚══════════════════════════════════════════════════════════════════════════════╝\n`);

  // ── SUMMARY TABLE ──
  const bWins = before.filter(r => r.outcome.isWin);
  const bLoss = before.filter(r => !r.outcome.isWin);
  const aWins = after.filter(r => r.outcome.isWin);
  const aLoss = after.filter(r => !r.outcome.isWin);

  console.log('┌──────────────────────────────────────────────────────────────────────────────────┐');
  console.log('│                          📊 WIN RATE COMPARISON                                   │');
  console.log('├──────────────┬──────────┬──────────┬──────────┬──────────┬───────────┬────────────┤');
  console.log('│              │  Total   │   Wins   │  Losses  │ Win Rate │  Avg HHI  │ Avg Buyers │');
  console.log('├──────────────┼──────────┼──────────┼──────────┼──────────┼───────────┼────────────┤');

  const bAvgHHI = before.length > 0 ? (before.reduce((s,r) => s + r.hhi, 0) / before.length).toFixed(3) : 'N/A';
  const bAvgBuy = before.length > 0 ? (before.reduce((s,r) => s + r.uniqueBuyers, 0) / before.length).toFixed(0) : 'N/A';
  const aAvgHHI = after.length > 0 ? (after.reduce((s,r) => s + r.hhi, 0) / after.length).toFixed(3) : 'N/A';
  const aAvgBuy = after.length > 0 ? (after.reduce((s,r) => s + r.uniqueBuyers, 0) / after.length).toFixed(0) : 'N/A';

  function row(label, data, wins, losses, avgHHI, avgBuy) {
    const wr = data.length > 0 ? pct(wins.length, data.length) : '—';
    console.log(`│ ${pad(label, 12)} │ ${pad(data.length, 8)} │ ${pad(wins.length, 8)} │ ${pad(losses.length, 8)} │ ${pad(wr + '%', 8)} │ ${pad(avgHHI, 9)} │ ${pad(avgBuy, 10)} │`);
  }

  row('⬅️  BEFORE', before, bWins, bLoss, bAvgHHI, bAvgBuy);
  row('➡️  AFTER',  after,  aWins, aLoss, aAvgHHI, aAvgBuy);

  // Delta row
  const deltaWR = before.length > 0 && after.length > 0 
    ? (parseFloat(pct(aWins.length, after.length)) - parseFloat(pct(bWins.length, before.length))).toFixed(1)
    : '—';
  const deltaSign = parseFloat(deltaWR) >= 0 ? '+' : '';
  const deltaHHI = before.length > 0 && after.length > 0
    ? (parseFloat(aAvgHHI) - parseFloat(bAvgHHI)).toFixed(3)
    : '—';
  const deltaBuy = before.length > 0 && after.length > 0
    ? (parseFloat(aAvgBuy) - parseFloat(bAvgBuy)).toFixed(0)
    : '—';
  
  console.log(`│ ${pad('Δ DELTA', 12)} │ ${pad('', 8)} │ ${pad('', 8)} │ ${pad('', 8)} │ ${pad(deltaSign + deltaWR + '%', 8)} │ ${pad(deltaSign + deltaHHI, 9)} │ ${pad((parseFloat(deltaBuy) >= 0 ? '+' : '') + deltaBuy, 10)} │`);
  console.log('└──────────────┴──────────┴──────────┴──────────┴──────────┴───────────┴────────────┘\n');

  // ── GATE DISTRIBUTION ──
  console.log('┌──────────────────────────────────────────────────────────┐');
  console.log('│                  🚪 GATE DISTRIBUTION                    │');
  console.log('├──────────────┬──────────┬──────────┬──────────┬──────────┤');
  console.log('│              │  PURE    │  ACTIVE  │  NONE    │  Total   │');

  const bPure = before.filter(r => r.gate === 'PURE');
  const bActive = before.filter(r => r.gate === 'ACTIVE');
  const bNone = before.filter(r => r.gate === 'NONE');
  const aPure = after.filter(r => r.gate === 'PURE');
  const aActive = after.filter(r => r.gate === 'ACTIVE');
  const aNone = after.filter(r => r.gate === 'NONE');

  function gateRow(label, data, pure, active, none) {
    console.log(`│ ${pad(label, 12)} │ ${pad(pure.length, 8)} │ ${pad(active.length, 8)} │ ${pad(none.length, 8)} │ ${pad(data.length, 8)} │`);
  }
  gateRow('⬅️  BEFORE', before, bPure, bActive, bNone);
  gateRow('➡️  AFTER',  after,  aPure, aActive, aNone);
  console.log('└──────────────┴──────────┴──────────┴──────────┴──────────┘\n');

  // ── OUTCOME BREAKDOWN ──
  console.log('┌──────────────────────────────────────────────────────────────────┐');
  console.log('│                     📈 OUTCOME BREAKDOWN                          │');
  console.log('├──────────────┬──────────┬──────────┬──────────┬──────────┬────────┤');
  console.log('│              │ GRAD_WIN │ GRAD_DUMP│  ALIVE   │  DEAD    │ OTHERS │');

  function counts(data, label) { return data.filter(r => r.outcome.label === label).length; }
  
  function outcomeRow(label, data) {
    console.log(`│ ${pad(label, 12)} │ ${pad(counts(data, 'GRAD_WIN'), 8)} │ ${pad(counts(data, 'GRAD_DUMP'), 8)} │ ${pad(counts(data, 'ALIVE'), 8)} │ ${pad(counts(data, 'DEAD'), 8)} │ ${pad(counts(data, 'WEAK') + counts(data, 'DEAD_MC') + counts(data, 'PENDING'), 6)} │`);
  }
  outcomeRow('⬅️  BEFORE', before);
  outcomeRow('➡️  AFTER',  after);
  console.log('└──────────────┴──────────┴──────────┴──────────┴──────────┴────────┘\n');

  // ── FEATURE DISTRIBUTIONS ──
  console.log('┌──────────────────────────────────────────────────────────────┐');
  console.log('│                  📊 FEATURE DISTRIBUTIONS                     │');
  console.log('├──────────────┬──────────┬──────────┬──────────┬──────────────┤');
  console.log('│              │ Avg HHI  │ Med HHI  │ Avg Sell%│ Avg NetFlow  │');

  function median(arr) {
    if (arr.length === 0) return 'N/A';
    const s = [...arr].sort((a,b) => a-b);
    return s[Math.floor(s.length / 2)];
  }

  function featRow(label, data) {
    const hhiVals = data.map(r => r.hhi);
    const sellVals = data.map(r => data.length > 0 ? (r.sells / r.trades * 100) : 0);
    const netVals = data.map(r => r.netFlow);
    const avgHHI = data.length > 0 ? (hhiVals.reduce((a,b)=>a+b,0)/data.length).toFixed(3) : 'N/A';
    const medHHI = data.length > 0 ? median(hhiVals).toFixed(3) : 'N/A';
    const avgSell = data.length > 0 ? (sellVals.reduce((a,b)=>a+b,0)/data.length).toFixed(1) + '%' : 'N/A';
    const avgNet = data.length > 0 ? (netVals.reduce((a,b)=>a+b,0)/data.length).toFixed(2) : 'N/A';
    console.log(`│ ${pad(label, 12)} │ ${pad(avgHHI, 8)} │ ${pad(medHHI, 8)} │ ${pad(avgSell, 8)} │ ${pad(avgNet, 12)} │`);
  }
  featRow('⬅️  BEFORE', before);
  featRow('➡️  AFTER',  after);
  console.log('└──────────────┴──────────┴──────────┴──────────┴──────────────┘\n');

  // ── AFTER ALERTS DETAIL ──
  if (after.length > 0) {
    console.log('┌───────────────────────────────────────────────────────────────────────────────────────────────────┐');
    console.log('│                             🆕 AFTER ALERTS (post two-gate deploy)                                  │');
    console.log('├────────┬──────────┬──────────┬──────┬───────┬───────┬───────┬─────────┬──────────┬────────────────┤');
    console.log('│ Symbol │ Gate     │ Outcome  │ HHI  │ Sells │ Buys  │ Trades│ NetFlow │ CreatorS │ MC             │');

    const sortedAfter = [...after].sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
    for (const r of sortedAfter.slice(0, 15)) {
      const mcStr = r.mc > 0 ? '$' + (r.mc >= 1000000 ? (r.mc/1e6).toFixed(1)+'M' : (r.mc/1000).toFixed(1)+'k') : '$0';
      console.log(`│ ${pad(r.symbol, 6)} │ ${pad(r.gate, 8)} │ ${pad(r.outcome.emoji + ' ' + r.outcome.label, 8)} │ ${pad(r.hhi.toFixed(3), 4)} │ ${pad(r.sells, 5)} │ ${pad(r.uniqueBuyers, 5)} │ ${pad(r.trades, 5)} │ ${pad(r.netFlow.toFixed(2), 7)} │ ${pad(r.creatorSells, 8)} │ ${pad(mcStr, 14)} │`);
    }
    console.log('└────────┴──────────┴──────────┴──────┴───────┴───────┴───────┴─────────┴──────────┴────────────────┘\n');
  } else {
    console.log('┌──────────────────────────────────────────────────────────────────────────────┐');
    console.log('│  ⏳ No alerts emitted yet after two-gate deploy.                             │');
    console.log('│     The system is actively filtering — this is GOOD.                         │');
    console.log(`│     Waiting for first PURE_ORGANIC or ACTIVE_ORGANIC signal...               │`);
    console.log('└──────────────────────────────────────────────────────────────────────────────┘\n');
  }

  // ── TOP WINNERS ──
  if (before.length > 0) {
    const topWinners = [...before].filter(r => r.outcome.isWin).sort((a,b) => b.mc - a.mc).slice(0, 3);
    if (topWinners.length > 0) {
      console.log('┌─────────────────────────────────────────────────────────┐');
      console.log('│              🏆 TOP WINNERS (all-time)                   │');
      console.log('├──────────┬──────────┬────────────┬──────┬───────────────┤');
      console.log('│ Symbol   │ Gate     │ MC         │ HHI  │ Outcome       │');
      for (const w of topWinners) {
        const mcStr = '$' + (w.mc/1000).toFixed(1) + 'k';
        console.log(`│ ${pad(w.symbol, 8)} │ ${pad(w.gate, 8)} │ ${pad(mcStr, 10)} │ ${pad(w.hhi.toFixed(3), 4)} │ ${pad(w.outcome.emoji+' '+w.outcome.label, 13)} │`);
      }
      console.log('└──────────┴──────────┴────────────┴──────┴───────────────┘\n');
    }
  }

  // ── FOOTER ──
  const elapsed = (Date.now() - TWO_GATE_DEPLOY.getTime()) / 3600000;
  console.log(`⏱️  ${elapsed.toFixed(1)}h since two-gate deploy  |  Total safe_early: ${allAlerts.length}  |  Before: ${before.length}  |  After: ${after.length}`);
  
  if (after.length === 0 && before.length > 0) {
    console.log(`📉 Signal reduction: ${before.length} → 0 (100% noise filtered!)`);
  }
  
  console.log('');

  await mongoose.disconnect();
  return after.length;
}

// ── Main ───────────────────────────────────────────────────────────
async function main() {
  const watch = process.argv.includes('--watch') || process.argv.includes('-w');

  if (watch) {
    console.log('🔄 Continuous monitoring mode. Press Ctrl+C to stop.\n');
    while (true) {
      await runDashboard();
      await new Promise(resolve => setTimeout(resolve, REFRESH_SEC * 1000));
    }
  } else {
    await runDashboard();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
