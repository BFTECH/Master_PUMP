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

  const fsSchema = new mongoose.Schema({}, { strict: false });
  const FeatureSnapshot = mongoose.model('FeatureSnapshot', fsSchema, 'featuresnapshots');

  // ────────────────────────────────────────────────────────────
  // TNOS — THE WINNER
  // ────────────────────────────────────────────────────────────
  const TNOS_MINT = 'pZgwPart5yoophCWoXctg32L4nonYj2gZxgxSqGpump';

  // Comparison: 3 failed post-fix tokens
  const FAILED_MINTS = [
    '3hUb8tK9zDQiH2zain1KBb5921EEQqpgTyYnCuw3pump', // DOGE - dead, MC $4.5k
    'E65nZ42LhXcJLFkqAanrPmwDPZ76kimpFBDgV9Pnpump', // chonky - dead, MC $3.9k
    '74QPLnMsrubP9888H2urvyzGAyBgC7NRs2CqKxQhpump', // RBLX - dead, MC $35.7k
  ];

  async function analyzeToken(label, mint) {
    console.log(`\n${'═'.repeat(70)}`);
    console.log(`🔬 ANÁLISIS FORENSE: ${label}`);
    console.log(`   Mint: ${mint}`);
    console.log(`${'═'.repeat(70)}`);

    const token = await Token.findOne({ mint }).lean();
    if (!token) {
      console.log('   ❌ Token NO encontrado en MongoDB');
      return null;
    }

    // ── TOKEN DOCUMENT ──
    console.log(`\n📋 TOKEN DOCUMENT:`);
    console.log(`   Name:         ${token.name || 'N/A'}`);
    console.log(`   Symbol:       ${token.symbol || 'N/A'}`);
    console.log(`   Status:       ${token.status || 'N/A'}`);
    console.log(`   FirstSeenAt:  ${token.firstSeenAt}`);
    console.log(`   MC:           $${((token.marketcap || 0) / 1000).toFixed(1)}k`);
    console.log(`   Liquidity:    $${((token.liquidity || 0) / 1000).toFixed(1)}k`);
    console.log(`   AlphaScore:   ${token.alphaScore || 'N/A'}`);
    console.log(`   RiskScore:    ${token.riskScore || 'N/A'}`);
    console.log(`   BlockReason:  ${token.blockReason || 'N/A'}`);
    console.log(`   BuyVelocity:  ${token.buyVelocity || 'N/A'}`);
    console.log(`   HolderCount:  ${token.holderCount || 'N/A'}`);

    // ── RISK BREAKDOWN ──
    const bd = token.riskBreakdown || {};
    console.log(`\n🛡️  RISK BREAKDOWN:`);
    for (const [key, val] of Object.entries(bd)) {
      const pct = typeof val === 'number' ? (val * 100).toFixed(2) + '%' : val;
      console.log(`   ${key.padEnd(28)}: ${pct}`);
    }

    // ── METRICS HISTORY ──
    if (token.metrics && token.metrics.length > 0) {
      console.log(`\n📈 METRICS HISTORY (${token.metrics.length} snapshots):`);
      for (let i = 0; i < Math.min(token.metrics.length, 5); i++) {
        const m = token.metrics[i];
        console.log(`   [${i}] alpha:${m.alphaScore || '?'} risk:${m.riskScore || '?'} mc:$${((m.marketcap || 0)/1000).toFixed(1)}k liq:$${((m.liquidity || 0)/1000).toFixed(1)}k`);
      }
    }

    // ── ALERT ──
    const alert = await Alert.findOne({ tokenMint: mint }).sort({ createdAt: 1 }).lean();
    if (alert) {
      const alertTime = new Date(alert.createdAt).getTime();
      const firstSeen = new Date(token.firstSeenAt).getTime();
      const ageAtAlert = (alertTime - firstSeen) / 1000;
      
      console.log(`\n🚨 ALERT:`);
      console.log(`   Type:         ${alert.alertType}`);
      console.log(`   CreatedAt:    ${alert.createdAt}`);
      console.log(`   Age at Alert: ${ageAtAlert.toFixed(1)}s`);
      console.log(`   Engine:       ${alert.engineName || 'N/A'} v${alert.engineVersion || '?'}`);
      console.log(`   TelegramSent: ${alert.telegramSent}`);
      console.log(`   ScoreSnapshot: ${JSON.stringify(alert.scoreSnapshot)}`);
    } else {
      console.log(`\n🚨 ALERT: No alert found`);
    }

    // ── TRADES ──
    const trades = await Trade.find({ mint }).sort({ timestamp: 1 }).lean();
    console.log(`\n💹 TRADES (${trades.length} total):`);

    if (trades.length > 0) {
      const firstTrade = trades[0];
      const lastTrade = trades[trades.length - 1];
      const tradeSpan = (new Date(lastTrade.timestamp).getTime() - new Date(firstTrade.timestamp).getTime()) / 1000;
      
      console.log(`   First trade:  ${firstTrade.timestamp} (${firstTrade.side}, ${firstTrade.amountSol} SOL)`);
      console.log(`   Last trade:   ${lastTrade.timestamp} (${lastTrade.side}, ${lastTrade.amountSol} SOL)`);
      console.log(`   Time span:    ${tradeSpan.toFixed(1)}s`);

      // Trade breakdown
      const buys = trades.filter(t => t.side === 'buy');
      const sells = trades.filter(t => t.side === 'sell');
      const totalBuyVol = buys.reduce((s, t) => s + (t.amountSol || 0), 0);
      const totalSellVol = sells.reduce((s, t) => s + (t.amountSol || 0), 0);
      
      console.log(`   Buys:         ${buys.length} (${totalBuyVol.toFixed(2)} SOL)`);
      console.log(`   Sells:        ${sells.length} (${totalSellVol.toFixed(2)} SOL)`);
      console.log(`   Net flow:     ${(totalBuyVol - totalSellVol).toFixed(2)} SOL`);

      // Unique wallets
      const allWallets = new Set(trades.map(t => t.wallet));
      const buyWallets = new Set(buys.map(t => t.wallet));
      const sellWallets = new Set(sells.map(t => t.wallet));
      console.log(`   Unique wallets:     ${allWallets.size}`);
      console.log(`   Unique buyers:      ${buyWallets.size}`);
      console.log(`   Unique sellers:     ${sellWallets.size}`);

      // Trade size distribution
      const buySizes = buys.map(t => t.amountSol || 0).sort((a, b) => b - a);
      const sellSizes = sells.map(t => t.amountSol || 0).sort((a, b) => b - a);
      
      console.log(`\n   📊 BUY SIZE DISTRIBUTION:`);
      console.log(`   Max buy:      ${buySizes[0]?.toFixed(3) || 0} SOL`);
      console.log(`   Avg buy:      ${(totalBuyVol / buys.length).toFixed(3)} SOL`);
      console.log(`   Top 3 buys:   ${buySizes.slice(0,3).map(s => s.toFixed(3)).join(', ')} SOL`);

      console.log(`\n   📊 SELL SIZE DISTRIBUTION:`);
      console.log(`   Max sell:     ${sellSizes[0]?.toFixed(3) || 0} SOL`);
      console.log(`   Avg sell:     ${sells.length > 0 ? (totalSellVol / sells.length).toFixed(3) : 'N/A'} SOL`);
      if (sellSizes.length > 0) {
        console.log(`   Top 3 sells:  ${sellSizes.slice(0,3).map(s => s.toFixed(3)).join(', ')} SOL`);
      }

      // First 60s activity
      const first60s = trades.filter(t => {
        const elapsed = (new Date(t.timestamp).getTime() - new Date(firstTrade.timestamp).getTime()) / 1000;
        return elapsed <= 60;
      });
      const buys60s = first60s.filter(t => t.side === 'buy');
      const buys60sWallets = new Set(buys60s.map(t => t.wallet));
      const vol60s = buys60s.reduce((s, t) => s + (t.amountSol || 0), 0);
      
      console.log(`\n   ⏱️  FIRST 60s ACTIVITY:`);
      console.log(`   Trades in 60s:       ${first60s.length}`);
      console.log(`   Buys in 60s:         ${buys60s.length}`);
      console.log(`   Unique buyers 60s:   ${buys60sWallets.size}`);
      console.log(`   Buy volume 60s:      ${vol60s.toFixed(2)} SOL`);
      console.log(`   Buyer diversity 60s: ${(buys60sWallets.size / first60s.length).toFixed(3)}`);

      // Wallet concentration (top buyers)
      const buyerVolumes = {};
      for (const t of buys) {
        buyerVolumes[t.wallet] = (buyerVolumes[t.wallet] || 0) + (t.amountSol || 0);
      }
      const sortedBuyers = Object.entries(buyerVolumes).sort((a, b) => b[1] - a[1]);
      
      console.log(`\n   👤 TOP BUYERS (by volume):`);
      for (let i = 0; i < Math.min(5, sortedBuyers.length); i++) {
        const [wallet, vol] = sortedBuyers[i];
        const share = (vol / totalBuyVol * 100).toFixed(1);
        console.log(`   ${i+1}. ${wallet.slice(0,8)}... ${vol.toFixed(2)} SOL (${share}% of buys)`);
      }

      // HHI (Herfindahl-Hirschman Index) for buyer concentration
      const hhi = sortedBuyers.reduce((sum, [, vol]) => sum + Math.pow(vol / totalBuyVol, 2), 0);
      console.log(`   📊 HHI (buyer concentration): ${hhi.toFixed(4)} (0=perfectly distributed, 1=one buyer)`);

      // Creator activity
      if (token.creator) {
        const creatorTrades = trades.filter(t => t.wallet === token.creator);
        const creatorBuys = creatorTrades.filter(t => t.side === 'buy');
        const creatorSells = creatorTrades.filter(t => t.side === 'sell');
        const creatorBuyVol = creatorBuys.reduce((s, t) => s + (t.amountSol || 0), 0);
        const creatorSellVol = creatorSells.reduce((s, t) => s + (t.amountSol || 0), 0);
        
        console.log(`\n   🎯 CREATOR ACTIVITY (${token.creator.slice(0,8)}...):`);
        console.log(`   Creator buys:   ${creatorBuys.length} (${creatorBuyVol.toFixed(3)} SOL)`);
        console.log(`   Creator sells:  ${creatorSells.length} (${creatorSellVol.toFixed(3)} SOL)`);
        console.log(`   Creator net:    ${(creatorBuyVol - creatorSellVol).toFixed(3)} SOL`);
        
        if (creatorSells.length > 0) {
          const firstSellTime = (new Date(creatorSells[0].timestamp).getTime() - new Date(firstTrade.timestamp).getTime()) / 1000;
          console.log(`   First creator sell at: +${firstSellTime.toFixed(1)}s`);
        }
      }
    }

    // ── DECISION TRACE ──
    const trace = await DecisionTrace.findOne({ token: mint }).lean();
    if (trace) {
      console.log(`\n🧠 DECISION TRACE:`);
      console.log(`   ROI 24h:            ${trace.roi24h != null ? trace.roi24h.toFixed(1) + '%' : 'N/D'}`);
      console.log(`   First Score:        ${trace.first?.finalScore || '?'}`);
      console.log(`   Best Score:         ${trace.best?.finalScore || '?'}`);
      console.log(`   Last Score:         ${trace.last?.finalScore || '?'}`);
      console.log(`   First Signal:       ${trace.firstSignalGenerated || '?'}`);
      console.log(`   Highest Signal:     ${trace.highestSignalReached || '?'}`);
      console.log(`   MC at Decision:     $${((trace.marketcapAtDecision || 0)/1000).toFixed(1)}k`);
      console.log(`   Liq at Decision:    $${((trace.liquidityAtDecision || 0)/1000).toFixed(1)}k`);
      console.log(`   Token Age at Decision: ${trace.tokenAgeAtDecisionMs || 0}ms`);
      console.log(`   Unique Buyers at Decision: ${trace.uniqueBuyersAtDecision || '?'}`);
      console.log(`   Rug Probability:    ${trace.rugProbability || '?'}`);
      console.log(`   Risk Tier:          ${trace.riskTier || '?'}`);
      console.log(`   Analysis Latency:   ${trace.analysisLatencyMs || 0}ms`);
      
      // First snapshot features
      if (trace.first?.features) {
        console.log(`\n   📊 FIRST SNAPSHOT FEATURES:`);
        for (const [k, v] of Object.entries(trace.first.features)) {
          console.log(`   ${k.padEnd(25)}: ${typeof v === 'number' ? v.toFixed(4) : v}`);
        }
      }

      // Gates at decision
      if (trace.first?.gates) {
        console.log(`\n   🚪 GATES AT DECISION:`);
        for (const [k, v] of Object.entries(trace.first.gates)) {
          console.log(`   ${k.padEnd(25)}: ${v}`);
        }
      }
    }

    return {
      mint,
      symbol: token.symbol,
      status: token.status,
      mc: token.marketcap || 0,
      liq: token.liquidity || 0,
      tradeCount: trades.length,
      uniqueBuyers: new Set(trades.filter(t => t.side === 'buy').map(t => t.wallet)).size,
      buys: trades.filter(t => t.side === 'buy').length,
      sells: trades.filter(t => t.side === 'sell').length,
      totalBuyVol: trades.filter(t => t.side === 'buy').reduce((s, t) => s + (t.amountSol || 0), 0),
      bd,
      ageAtAlert: alert ? ((new Date(alert.createdAt).getTime() - new Date(token.firstSeenAt).getTime()) / 1000) : null,
      first60sBuyers: (() => {
        const ft = trades[0];
        if (!ft) return 0;
        return new Set(
          trades.filter(t => {
            const e = (new Date(t.timestamp).getTime() - new Date(ft.timestamp).getTime()) / 1000;
            return e <= 60 && t.side === 'buy';
          }).map(t => t.wallet)
        ).size;
      })(),
      first60sTrades: trades.filter(t => {
        const ft = trades[0];
        if (!ft) return false;
        return (new Date(t.timestamp).getTime() - new Date(ft.timestamp).getTime()) / 1000 <= 60;
      }).length,
      trace
    };
  }

  // Analyze TNOS
  const tnos = await analyzeToken('🏆 TNOS (GANADOR - $77M MC)', TNOS_MINT);

  // Analyze failed tokens
  const failures = [];
  for (const mint of FAILED_MINTS) {
    const sym = mint.slice(0, 8);
    const r = await analyzeToken(`💀 ${sym} (FALLIDO)`, mint);
    if (r) failures.push(r);
  }

  // ────────────────────────────────────────────────────────────
  // COMPARATIVE ANALYSIS
  // ────────────────────────────────────────────────────────────
  if (tnos && failures.length > 0) {
    console.log(`\n\n${'═'.repeat(70)}`);
    console.log(`📊 COMPARATIVA DIRECTA: TNOS vs FALLIDOS`);
    console.log(`${'═'.repeat(70)}\n`);

    const header = [
      'Métrica'.padEnd(32),
      '🏆 TNOS'.padEnd(18),
      ...failures.map((f, i) => `💀 ${f.symbol || ('FALLIDO'+(i+1))}`.padEnd(18))
    ];
    console.log(header.join(''));

    const compare = (label, tnosVal, failVals, fmt) => {
      const row = [
        label.padEnd(32),
        fmt(tnosVal).padEnd(18),
        ...failVals.map(v => fmt(v).padEnd(18))
      ];
      console.log(row.join(''));
    };

    compare('Status', tnos.status, failures.map(f => f.status), v => String(v));
    compare('MarketCap', tnos.mc, failures.map(f => f.mc), v => '$' + (v/1000).toFixed(1) + 'k');
    compare('Liquidity', tnos.liq, failures.map(f => f.liq), v => '$' + (v/1000).toFixed(1) + 'k');
    compare('Total Trades', tnos.tradeCount, failures.map(f => f.tradeCount), v => String(v));
    compare('Unique Buyers', tnos.uniqueBuyers, failures.map(f => f.uniqueBuyers), v => String(v));
    compare('Buys / Sells', tnos.buys + '/' + tnos.sells, failures.map(f => f.buys + '/' + f.sells), v => String(v));
    compare('Total Buy Vol (SOL)', tnos.totalBuyVol, failures.map(f => f.totalBuyVol), v => v.toFixed(2));
    compare('Age at Alert', tnos.ageAtAlert || 0, failures.map(f => f.ageAtAlert || 0), v => v.toFixed(1) + 's');
    compare('Buyers in 60s', tnos.first60sBuyers, failures.map(f => f.first60sBuyers), v => String(v));
    compare('Trades in 60s', tnos.first60sTrades, failures.map(f => f.first60sTrades), v => String(v));
    
    console.log('');
    compare('bundledSupply', tnos.bd?.bundledSupply || 0, failures.map(f => f.bd?.bundledSupply || 0), v => (v*100).toFixed(2) + '%');
    compare('sniperOnlyActivity', tnos.bd?.sniperOnlyActivity || 0, failures.map(f => f.bd?.sniperOnlyActivity || 0), v => (v*100).toFixed(1) + '%');
    compare('fakeMomentum', tnos.bd?.fakeMomentum || 0, failures.map(f => f.bd?.fakeMomentum || 0), v => (v*100).toFixed(1) + '%');
    compare('creatorConcentration', tnos.bd?.creatorConcentration || 0, failures.map(f => f.bd?.creatorConcentration || 0), v => (v*100).toFixed(1) + '%');
    compare('recycledDeployer', tnos.bd?.recycledDeployer || 0, failures.map(f => f.bd?.recycledDeployer || 0), v => (v*100).toFixed(1) + '%');
    compare('instantDumps', tnos.bd?.instantDumps || 0, failures.map(f => f.bd?.instantDumps || 0), v => (v*100).toFixed(1) + '%');
    compare('washTrading', tnos.bd?.washTrading || 0, failures.map(f => f.bd?.washTrading || 0), v => (v*100).toFixed(1) + '%');
    compare('suspiciousHolderDist', tnos.bd?.suspiciousHolderDist || 0, failures.map(f => f.bd?.suspiciousHolderDist || 0), v => (v*100).toFixed(3) + '%');
    compare('sameFundingWallets', tnos.bd?.sameFundingWallets || 0, failures.map(f => f.bd?.sameFundingWallets || 0), v => (v*100).toFixed(1) + '%');
    compare('fakeLiquidity', tnos.bd?.fakeLiquidity || 0, failures.map(f => f.bd?.fakeLiquidity || 0), v => (v*100).toFixed(1) + '%');

    // ROI from traces
    console.log('');
    compare('ROI 24h (Trace)', tnos.trace?.roi24h, failures.map(f => f.trace?.roi24h), v => v != null ? v.toFixed(1) + '%' : 'N/D');
  }

  // ────────────────────────────────────────────────────────────
  // IDENTIFYING WINNER PATTERNS
  // ────────────────────────────────────────────────────────────
  if (tnos) {
    console.log(`\n\n${'═'.repeat(70)}`);
    console.log(`🎯 PATRONES QUE DIFERENCIAN A TNOS DE LOS FALLIDOS`);
    console.log(`${'═'.repeat(70)}\n`);

    const patterns = [];

    // Pattern 1: bundledSupply near zero
    if (tnos.bd?.bundledSupply < 0.01) {
      const failedBundled = failures.map(f => (f.bd?.bundledSupply || 0) * 100);
      patterns.push(`1. 🟢 BUNDLED SUPPLY CASI CERO: TNOS=${(tnos.bd.bundledSupply*100).toFixed(3)}% vs fallidos=${failedBundled.map(v=>v.toFixed(1)+'%').join(', ')}`);
    }

    // Pattern 2: High number of unique buyers relative to trades
    const tnosBuyerRatio = tnos.uniqueBuyers / tnos.tradeCount;
    const failRatios = failures.map(f => f.uniqueBuyers / f.tradeCount);
    patterns.push(`2. 📊 BUYER DIVERSITY: TNOS=${tnosBuyerRatio.toFixed(2)} (${tnos.uniqueBuyers}/${tnos.tradeCount}) vs fallidos=${failRatios.map((r,i) => r.toFixed(2)+' ('+failures[i].uniqueBuyers+'/'+failures[i].tradeCount+')').join(', ')}`);

    // Pattern 3: No early creator sells
    if (tnos.bd?.instantDumps === 0) {
      const failedDumps = failures.map(f => ((f.bd?.instantDumps || 0) * 100).toFixed(0) + '%');
      patterns.push(`3. 🚫 INSTANT DUMPS: TNOS=0% vs fallidos=${failedDumps.join(', ')}`);
    }

    // Pattern 4: High 60s activity
    patterns.push(`4. ⏱️  ACTIVITY IN FIRST 60s: TNOS=${tnos.first60sBuyers} buyers in ${tnos.first60sTrades} trades vs fallidos=${failures.map(f => f.first60sBuyers+' buyers in '+f.first60sTrades+' trades').join(', ')}`);

    // Pattern 5: sniperOnlyActivity
    const tnosSniper = (tnos.bd?.sniperOnlyActivity || 0) * 100;
    const failSnipers = failures.map(f => ((f.bd?.sniperOnlyActivity || 0) * 100).toFixed(0) + '%');
    patterns.push(`5. 🎯 SNIPER ACTIVITY: TNOS=${tnosSniper.toFixed(0)}% vs fallidos=${failSnipers.join(', ')}`);

    for (const p of patterns) console.log(p);
  }

  console.log('\n═══ FIN DEL ANÁLISIS FORENSE ═══\n');
  process.exit(0);
}

run().catch(err => { console.error(err); process.exit(1); });
