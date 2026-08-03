const mongoose = require('mongoose');
const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

async function main() {
  await mongoose.connect(mongoUri);
  const Token = mongoose.model('Token', new mongoose.Schema({}, { strict: false }), 'tokens');

  // Fetch 500 graduated tokens (tokens that did NOT collapse and reached Raydium)
  const graduated = await Token.find({ status: 'graduated' }).limit(500).lean();

  // Fetch 500 dead_early tokens (tokens that collapsed immediately)
  const deadEarly = await Token.find({ status: 'dead_early' }).limit(500).lean();

  console.log(`=== ANÁLISIS EMPÍRICO DE BASE DE DATOS ===`);
  console.log(`Muestra: ${graduated.length} Tokens Graduados (Sobrevivientes Sólidos) vs ${deadEarly.length} Tokens Dead Early (Colapsados)\n`);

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

  console.log('📌 1. PARAMETROS DE TOKENS GRADUADOS / SOBREVIVIENTES SÓLIDOS:');
  console.log(JSON.stringify(calcStats(graduated), null, 2));

  console.log('\n📌 2. PARAMETROS DE TOKENS COLAPSADOS / RUGS (DEAD EARLY):');
  console.log(JSON.stringify(calcStats(deadEarly), null, 2));

  console.log('\n--- 10 EJEMPLOS REALES DE TOKENS GRADUADOS ---');
  graduated.slice(0, 10).forEach((t, i) => {
    console.log(`${i+1}. Symbol: ${t.symbol.padEnd(12)} (${t.mint}) | Vel: ${t.buyVelocity} b/s | Holders: ${t.holders} | Risk: ${t.riskScore}% | Alpha: ${t.alphaScore}`);
  });

  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
