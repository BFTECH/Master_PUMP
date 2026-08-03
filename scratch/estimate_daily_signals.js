const mongoose = require('mongoose');
const mongoUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

async function main() {
  await mongoose.connect(mongoUri);
  const Token = mongoose.model('Token', new mongoose.Schema({}, { strict: false }), 'tokens');

  // Query tokens created in the last 24 hours (or total tokens divided by timeframe)
  const now = Date.now();
  const twentyFourHoursAgo = new Date(now - 24 * 60 * 60 * 1000);

  const tokensLast24h = await Token.countDocuments({ firstSeenAt: { $gte: twentyFourHoursAgo } });

  // Count tokens matching the exact Survivor criteria
  const survivorCandidatesLast24h = await Token.find({
    firstSeenAt: { $gte: twentyFourHoursAgo },
    buyVelocity: { $gte: 0.2, $lte: 2.0 },
    holders: { $gte: 15 },
    riskScore: { $lte: 20 }
  }).lean();

  // Filter out any with hard gating risk breakdown
  const cleanSurvivors = survivorCandidatesLast24h.filter(t => {
    const bd = t.riskBreakdown;
    if (!bd) return true;
    if (bd.recycledDeployer && bd.recycledDeployer >= 1.0) return false;
    if (bd.fakeLiquidity && bd.fakeLiquidity >= 1.0) return false;
    if (bd.bundledSupply && bd.bundledSupply >= 1.0) return false;
    return true;
  });

  console.log(`=== ESTIMACIÓN DE SEÑALES DIARIAS ===`);
  console.log(`Total tokens evaluados en las últimas 24h: ${tokensLast24h}`);
  console.log(`Tokens que cumplen con el criterio "Sobrevivientes": ${cleanSurvivors.length}`);

  // Display top 5 examples from last 24h
  console.log('\nEjemplos detectados en las últimas 24h:');
  cleanSurvivors.slice(0, 5).forEach((t, i) => {
    console.log(`${i+1}. ${t.symbol} (${t.mint}) | Vel: ${t.buyVelocity} b/s | Holders: ${t.holders} | Risk: ${t.riskScore}% | Status: ${t.status}`);
  });

  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
