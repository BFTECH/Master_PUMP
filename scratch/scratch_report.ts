import mongoose from 'mongoose';
import dotenv from 'dotenv';
import Alert from '../src/models/Alert';
import Token from '../src/models/Token';

dotenv.config({ path: '/var/www/master_pump/.env' });

async function run() {
  await mongoose.connect(process.env.MONGO_URI as string);

  // Query safe_early alerts from the last 24 hours
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const alerts = await Alert.find({
    alertType: 'safe_early',
    createdAt: { $gte: oneDayAgo }
  }).sort({ createdAt: -1 }).lean();

  const mints = Array.from(new Set(alerts.map((a: any) => a.tokenMint)));
  const tokens = await Token.find({ mint: { $in: mints } }).lean();
  const tokenMap = new Map(tokens.map((t: any) => [t.mint, t]));

  const winners: { rawSymbol: string; mc: number; status: string }[] = [];
  const seen = new Set<string>();

  for (const a of alerts) {
    const t = tokenMap.get(a.tokenMint);
    if (t && t.marketcap > 30000 && !seen.has(a.tokenMint)) {
      seen.add(a.tokenMint);
      winners.push({ 
        rawSymbol: (t.symbol || '???').trim().substring(0, 7), 
        mc: t.marketcap, 
        status: t.status || 'unknown' 
      });
    }
  }

  winners.sort((a, b) => b.mc - a.mc);

  const graduated = winners.filter(w => w.status === 'graduated');
  const others = winners.filter(w => w.status !== 'graduated');

  const dateStr = new Date().toLocaleDateString('es-ES', {
    day: '2-digit', month: 'short', year: 'numeric'
  });

  let msg = `🏆 <b>GANADORES</b> • ${dateStr}\n\n`;

  const topMC = graduated.length > 0 ? graduated[0] : null;
  let over10M = 0;
  let over1M = 0;
  let under1M = 0;
  
  for (const w of graduated) {
    if (w.mc >= 10_000_000) over10M++;
    else if (w.mc >= 1_000_000) over1M++;
    else under1M++;
  }

  msg += `🎓 <b>Graduados Raydium:</b> ${graduated.length}\n`;
  if (topMC) {
    const topMcStr = topMC.mc >= 1e6 ? (topMC.mc / 1e6).toFixed(1) + 'M' : (topMC.mc / 1e3).toFixed(0) + 'K';
    const safeTopSym = topMC.rawSymbol.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    msg += `🏅 <b>Top MC:</b> ${safeTopSym} (${topMcStr})\n`;
  }
  msg += `📈 &gt;10M: ${over10M} | &gt;1M: ${over1M} | &lt;1M: ${under1M}\n\n`;

  const buildTable = (items: typeof winners) => {
    let table = `<code>#  TOKEN     MC      P\n`;
    table += `───────────────────────\n`;
    items.forEach((w, i) => {
      const rank = (i + 1).toString().padEnd(2, ' ');
      let rawSym = w.rawSymbol;
      rawSym = rawSym.padEnd(7, ' ');
      const safeSym = rawSym.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      
      let mcStr = '';
      if (w.mc >= 1e9) mcStr = (w.mc / 1e9).toFixed(1) + 'B';
      else if (w.mc >= 1e6) mcStr = (w.mc / 1e6).toFixed(1) + 'M';
      else if (w.mc >= 1e3) mcStr = (w.mc / 1e3).toFixed(0) + 'K';
      else mcStr = w.mc.toString();
      mcStr = mcStr.padStart(6, ' ');

      const priceUsd = w.mc / 1_000_000_000;
      let priceStr = priceUsd < 0.0001 ? priceUsd.toFixed(5) : priceUsd.toFixed(4);
      priceStr = priceStr.replace(/^0\./, '.'); 
      priceStr = priceStr.padStart(6, ' ');

      table += `${rank} ${safeSym} ${mcStr} ${priceStr}\n`;
    });
    table += `</code>`;
    return table;
  };

  if (graduated.length > 0) {
    msg += buildTable(graduated) + '\n';
  }

  if (others.length > 0) {
    msg += `\n💀 <b>MUERTOS MC &gt; $30k:</b>\n`;
    msg += buildTable(others) + '\n';
  }

  const totalAlerts = await Alert.countDocuments({ alertType: 'safe_early' });
  const winRate = totalAlerts > 0 ? (winners.length / totalAlerts * 100).toFixed(1) : '0';

  msg += '\n📊 <b>STATS GENERALES:</b>\n';
  msg += `• ${totalAlerts} alertas | ${winners.length} ganadores (${winRate}% win rate)\n`;
  msg += '\n🤖 <i>Master PUMP Bot</i>';

  console.log('=== REPORT START ===');
  console.log(msg);
  console.log('=== REPORT END ===');

  process.exit(0);
}

run().catch(console.error);
