const mongoose = require('mongoose');
const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

async function main() {
  await mongoose.connect(mongoUri);
  const Token = mongoose.model('Token', new mongoose.Schema({}, { strict: false }), 'tokens');

  // 1. Find tokens with status 'promising' or 'high_conviction_candidate' or high metrics length / high holders
  const survivors = await Token.find({
    $or: [
      { status: { $in: ['promising', 'high_conviction_candidate'] } },
      { holders: { $gte: 20 } },
      { buyVelocity: { $gte: 0.2, $lte: 3.0 }, holders: { $gte: 15 } }
    ],
    riskScore: { $lte: 45 }
  }).limit(300).lean();

  // 2. Find dead early tokens (tokens that collapsed immediately)
  const deadEarly = await Token.find({
    status: 'dead_early'
  }).limit(500).lean();

  console.log(`=== ANÁLISIS COMPARATIVO DE DATOS EN VIVO ===`);
  console.log(`Muestra: ${survivors.length} tokens Sobrevivientes Sólidos vs ${deadEarly.length} tokens Dead Early (Rugs)\n`);

  function calcStats(list) {
    if (!list.length) return {};
    let sumVel = 0, sumHolders = 0, sumMc = 0, sumLiq = 0, sumRisk = 0, sumAlpha = 0;
    let vels = [], holdersArr = [], mcs = [], liqs = [], risks = [];

    list.forEach(t => {
      const v = t.buyVelocity || 0;
      const h = t.holders || 0;
      const mc = t.marketcap || 0;
      const l = t.liquidity || 0;
      const r = t.riskScore || 0;
      const a = t.alphaScore || 0;

      sumVel += v;
      sumHolders += h;
      sumMc += mc;
      sumLiq += l;
      sumRisk += r;
      sumAlpha += a;

      vels.push(v);
      holdersArr.push(h);
      mcs.push(mc);
      liqs.push(l);
      risks.push(r);
    });

    const median = arr => {
      if (!arr.length) return 0;
      const sorted = [...arr].sort((a,b)=>a-b);
      return sorted[Math.floor(sorted.length/2)];
    };

    const count = list.length;
    return {
      count,
      avgBuyVelocity: (sumVel / count).toFixed(2),
      medianBuyVelocity: median(vels).toFixed(2),
      avgHolders: Math.round(sumHolders / count),
      medianHolders: median(holdersArr),
      avgMarketcap: (sumMc / count).toFixed(1),
      medianMarketcap: median(mcs).toFixed(1),
      avgLiquidity: Math.round(sumLiq / count),
      medianLiquidity: median(liqs),
      avgRiskScore: (sumRisk / count).toFixed(1),
      avgAlphaScore: (sumAlpha / count).toFixed(1)
    };
  }

  console.log('📌 1. PARAMETROS DE TOKENS SOBREVIVIENTES (NO SE DESPLOMAN):');
  console.log(JSON.stringify(calcStats(survivors), null, 2));

  console.log('\n📌 2. PARAMETROS DE TOKENS QUE SE DESPLOMARON (DEAD EARLY / RUGS):');
  console.log(JSON.stringify(calcStats(deadEarly), null, 2));

  console.log('\n--- TOP 10 EJEMPLOS DE TOKENS SOBREVIVIENTES ---');
  survivors.slice(0, 10).forEach((t, i) => {
    const ageMin = t.firstSeenAt ? ((Date.now() - new Date(t.firstSeenAt).getTime()) / 60000).toFixed(1) : 'N/A';
    console.log(`${i+1}. ${t.symbol.padEnd(12)} (${t.mint.substring(0, 10)}...) | Vel: ${t.buyVelocity} b/s | Holders: ${t.holders} | Risk: ${t.riskScore}% | Alpha: ${t.alphaScore} | Status: ${t.status}`);
  });

  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
