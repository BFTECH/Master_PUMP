const mongoose = require('mongoose');
const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

async function main() {
  await mongoose.connect(mongoUri);
  const Token = mongoose.model('Token', new mongoose.Schema({}, { strict: false }), 'tokens');

  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Criteria A: Strict (buyVelocity 0.2-2.0, holders >= 10, risk <= 25)
  const strict = await Token.countDocuments({
    firstSeenAt: { $gte: twentyFourHoursAgo },
    buyVelocity: { $gte: 0.2, $lte: 3.0 },
    riskScore: { $lte: 25 }
  });

  // Criteria B: Balanced (buyVelocity >= 0.1, risk <= 30)
  const balanced = await Token.countDocuments({
    firstSeenAt: { $gte: twentyFourHoursAgo },
    buyVelocity: { $gte: 0.1 },
    riskScore: { $lte: 30 }
  });

  // Criteria C: Promising / Graduated in last 24h
  const graduated24h = await Token.countDocuments({
    lastUpdatedAt: { $gte: twentyFourHoursAgo },
    status: { $in: ['graduated', 'promising'] }
  });

  console.log(`=== ESTIMACIÓN REALISTA DE SEÑALES DIARIAS (ÚLTIMAS 24 HORAS) ===`);
  console.log(`1. Criterio Conservador (Sobrevivientes Sólidos): ~${strict} señales/día (${(strict/24).toFixed(1)} señales/hora)`);
  console.log(`2. Criterio Balanceado (Mayor Cobertura):       ~${balanced} señales/día (${(balanced/24).toFixed(1)} señales/hora)`);
  console.log(`3. Tokens Graduados/Prometedores Reales (24h):   ${graduated24h} tokens/día`);

  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
