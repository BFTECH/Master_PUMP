import mongoose from 'mongoose';
import Token from '../src/models/Token';
import { config } from '../src/shared/config';

async function main() {
  await mongoose.connect(config.mongoUri);
  console.log('Connected to MongoDB for Fast Survivor Analysis...\n');

  // Find tokens with highest market cap retention (Market Cap >= $15,000)
  const survivors = await Token.find({
    marketcap: { $gte: 15000 },
    riskScore: { $lte: 40 }
  })
  .sort({ marketcap: -1 })
  .limit(200)
  .lean();

  // Find dead early / rug tokens
  const rugs = await Token.find({
    status: 'dead_early'
  })
  .sort({ firstSeenAt: -1 })
  .limit(500)
  .lean();

  console.log(`Analyzing ${survivors.length} High-MC Survivors vs ${rugs.length} Dead/Rug Tokens...\n`);

  function calcStats(list: any[]) {
    let count = list.length;
    if (!count) return {};
    
    let sumVel = 0, sumHolders = 0, sumMc = 0, sumLiq = 0, sumRisk = 0, sumAlpha = 0;
    let velList: number[] = [];
    let mcList: number[] = [];
    let liqList: number[] = [];

    list.forEach(t => {
      const vel = t.buyVelocity || 0;
      const mc = t.marketcap || 0;
      const liq = t.liquidity || 0;
      
      sumVel += vel;
      sumMc += mc;
      sumLiq += liq;
      sumHolders += (t.holders || 0);
      sumRisk += (t.riskScore || 0);
      sumAlpha += (t.alphaScore || 0);

      velList.push(vel);
      mcList.push(mc);
      liqList.push(liq);
    });

    const median = (arr: number[]) => {
      const sorted = [...arr].sort((a,b)=>a-b);
      return sorted[Math.floor(sorted.length/2)];
    };

    return {
      count,
      avgMarketcap: Math.round(sumMc / count),
      medianMarketcap: Math.round(median(mcList)),
      avgLiquidity: Math.round(sumLiq / count),
      medianLiquidity: Math.round(median(liqList)),
      avgBuyVelocity: parseFloat((sumVel / count).toFixed(3)),
      medianBuyVelocity: parseFloat((median(velList)).toFixed(3)),
      avgHolders: Math.round(sumHolders / count),
      avgRiskScore: parseFloat((sumRisk / count).toFixed(1)),
      avgAlphaScore: parseFloat((sumAlpha / count).toFixed(1)),
    };
  }

  console.log('=== 1. SOBREVIVIENTES (Market Cap >= $15,000 | Risk <= 40%) ===');
  console.log(JSON.stringify(calcStats(survivors), null, 2));

  console.log('\n=== 2. RUGBULLS / COLAPSADOS (status: dead_early) ===');
  console.log(JSON.stringify(calcStats(rugs), null, 2));

  // Sample top 10 survivors to inspect their individual profiles
  console.log('\n=== MUESTRA DE 10 TOKENS SOBREVIVIENTES DESTACADOS ===');
  survivors.slice(0, 10).forEach((t, i) => {
    console.log(`${i+1}. Symbol: ${t.symbol.padEnd(12)} | MC: $${(t.marketcap||0).toString().padEnd(7)} | Liq: $${(t.liquidity||0).toString().padEnd(6)} | Vel: ${t.buyVelocity} buys/s | Holders: ${t.holders} | Risk: ${t.riskScore}% | Alpha: ${t.alphaScore}`);
  });

  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
