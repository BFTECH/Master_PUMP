const mongoose = require('mongoose');
const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

async function main() {
  await mongoose.connect(mongoUri);
  console.log('Connected to MongoDB');

  const Token = mongoose.model('Token', new mongoose.Schema({}, { strict: false }), 'tokens');

  // Fetch a sample of 2000 tokens
  const sample = await Token.find({}).limit(3000).lean();
  console.log(`Fetched ${sample.length} tokens for empirical analysis.\n`);

  const survivors = sample.filter(t => (t.marketcap >= 10000 || t.status === 'promising') && (t.riskScore || 0) <= 50);
  const rugs = sample.filter(t => t.status === 'dead_early' || (t.riskScore || 0) >= 80);

  function summarize(arr, label) {
    if (!arr.length) return console.log(`No data for ${label}`);
    
    let sumMc = 0, sumLiq = 0, sumVel = 0, sumHolders = 0, sumRisk = 0, sumAlpha = 0;
    arr.forEach(t => {
      sumMc += (t.marketcap || 0);
      sumLiq += (t.liquidity || 0);
      sumVel += (t.buyVelocity || 0);
      sumHolders += (t.holders || 0);
      sumRisk += (t.riskScore || 0);
      sumAlpha += (t.alphaScore || 0);
    });

    console.log(`=== ${label} (n = ${arr.length}) ===`);
    console.log(`- Market Cap Promedio: $${Math.round(sumMc / arr.length).toLocaleString()}`);
    console.log(`- Liquidez Promedio:   $${Math.round(sumLiq / arr.length).toLocaleString()}`);
    console.log(`- Buy Velocity:        ${(sumVel / arr.length).toFixed(2)} compras/seg`);
    console.log(`- Holders Promedio:    ${Math.round(sumHolders / arr.length)} holders`);
    console.log(`- Risk Score Promedio: ${(sumRisk / arr.length).toFixed(1)}%`);
    console.log(`- Alpha Score Promedio: ${(sumAlpha / arr.length).toFixed(1)}`);
    console.log('');
  }

  summarize(survivors, 'TOKENS QUE NO CAEN / SOBREVIVIENTES SÓLIDOS');
  summarize(rugs, 'TOKENS COLAPSADOS / RUGS / DEAD EARLY');

  // Print top 10 survivors
  console.log('--- EJEMPLOS REALES DE TOKENS SOBREVIVIENTES ---');
  survivors.slice(0, 10).forEach((t, i) => {
    console.log(`${i+1}. ${t.symbol || 'N/A'} (${t.mint}) -> MC: $${t.marketcap || 0} | Liq: $${t.liquidity || 0} | Vel: ${t.buyVelocity || 0} | Holders: ${t.holders || 0} | Risk: ${t.riskScore || 0}%`);
  });

  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
