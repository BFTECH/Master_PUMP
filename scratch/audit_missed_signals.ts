/**
 * AUDIT MISSED SIGNALS — Two-Gate System (lightweight edition)
 * 
 * Analiza tokens recientes para detectar cuáles cumplían los criterios
 * del Two-Gate System pero NO fueron alertados como safe_early.
 * 
 * Optimizado para RAM y RPC Free Tier: máximo 100 tokens, 24h, sin agregaciones pesadas.
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';

const tokenSchema = new mongoose.Schema(
  { mint: String, symbol: String, name: String, creator: String, firstSeenAt: Date, status: String, riskBreakdown: { buyerHHI: Number, creatorSells: Number, bundledSupply: Number, recycledDeployer: Number, fakeMomentum: Number } },
  { strict: false, collection: 'tokens' }
);
const tradeSchema = new mongoose.Schema(
  { mint: String, wallet: String, side: String, timestamp: Date },
  { strict: false, collection: 'trades' }
);
const alertSchema = new mongoose.Schema(
  { tokenMint: String, alertType: String, createdAt: Date, telegramSent: Boolean },
  { strict: false, collection: 'alerts' }
);

interface Candidate { mint: string; symbol: string; name: string; firstSeenAt: Date; hhi: number; creatorSells: number; bundledSupply: number; recycledDeployer: number; fakeMomentum: number; }
interface Result { mint: string; symbol: string; name: string; ageSec: number; hhi: number; tradeCount: number; sellCount: number; uniqueBuyers: number; creatorSells: number; bundledSupply: number; recycledDeployer: number; fakeMomentum: number; gate: string; reason: string; alerted: boolean; }

async function main() {
  console.log('🔍 AUDIT MISSED SIGNALS — Two-Gate System (24h window)');
  console.log('═'.repeat(55));

  await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  console.log('✅ MongoDB connected.\n');

  const Token = mongoose.model('Token', tokenSchema);
  const Trade = mongoose.model('Trade', tradeSchema);
  const Alert = mongoose.model('Alert', alertSchema);

  // ── Step 1: Find recent tokens with riskBreakdown (max 100, last 24h) ────
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

  console.log(`📋 Querying tokens since ${cutoff.toISOString()} (max 100)...`);
  const docs = await Token.find({
    firstSeenAt: { $gte: cutoff },
    'riskBreakdown.buyerHHI': { $exists: true },
    'riskBreakdown.creatorSells': { $exists: true },
    'riskBreakdown.bundledSupply': { $exists: true },
    'riskBreakdown.recycledDeployer': { $exists: true },
    'riskBreakdown.fakeMomentum': { $exists: true },
  })
    .select('mint symbol name firstSeenAt riskBreakdown')
    .sort({ firstSeenAt: -1 })
    .limit(100)
    .lean()
    .maxTimeMS(10000);

  console.log(`   Found ${docs.length} tokens with riskBreakdown.`);

  // ── Step 2: Pre-filter (bundle < 0.2, deployer === 0, fakeMom < 0.7) ──
  const candidates: Candidate[] = [];
  for (const d of docs) {
    const rb = d.riskBreakdown;
    if ((rb.bundledSupply ?? 1) < 0.2 && (rb.recycledDeployer ?? 1) === 0 && (rb.fakeMomentum ?? 1) < 0.7) {
      candidates.push({
        mint: d.mint, symbol: d.symbol || '???', name: d.name || 'Unknown',
        firstSeenAt: d.firstSeenAt || new Date(),
        hhi: rb.buyerHHI ?? 1, creatorSells: rb.creatorSells ?? 0,
        bundledSupply: rb.bundledSupply ?? 0, recycledDeployer: rb.recycledDeployer ?? 0,
        fakeMomentum: rb.fakeMomentum ?? 0,
      });
    }
  }
  console.log(`   Pre-filter passed: ${candidates.length} (bundle<0.2, deployer=0, fakeMom<0.7)`);

  if (candidates.length === 0) {
    console.log('\n⚠️  No candidates. Exiting.');
    await mongoose.disconnect(); process.exit(0);
  }

  // ── Step 3: Lightweight trade stats per candidate (individual queries) ────
  const mints = candidates.map(c => c.mint);
  
  // Batch alert lookup
  console.log(`\n📢 Checking safe_early alerts...`);
  const alerts = await Alert.find({
    tokenMint: { $in: mints },
    alertType: 'safe_early',
  }).select('tokenMint').lean().maxTimeMS(10000);
  const alertedSet = new Set(alerts.map(a => a.tokenMint));
  console.log(`   safe_early alerts found: ${alertedSet.size}`);

  // ── Step 4: Evaluate each candidate ──────────────────────────────────────
  console.log(`\n🔬 Evaluating ${candidates.length} candidates against Two-Gate...\n`);

  const results: Result[] = [];
  let qualified = 0, pureCount = 0, activeCount = 0, alertedCount = 0;
  let queried = 0;

  for (const c of candidates) {
    queried++;
    if (queried % 25 === 0) console.log(`   Progress: ${queried}/${candidates.length}...`);

    // Lightweight count queries (indexed on mint)
    const [tradeCount, sellCount] = await Promise.all([
      Trade.countDocuments({ mint: c.mint }).maxTimeMS(3000),
      Trade.countDocuments({ mint: c.mint, side: 'sell' }).maxTimeMS(3000),
    ]);

    const ageSec = (Date.now() - c.firstSeenAt.getTime()) / 1000;
    const isAlerted = alertedSet.has(c.mint);

    // uniqueBuyers via distinct (cheap on indexed field)
    let uniqueBuyers = 0;
    if (tradeCount >= 5) {
      const buyers = await Trade.distinct('wallet', { mint: c.mint, side: 'buy' }).maxTimeMS(3000);
      uniqueBuyers = buyers.length;
    }

    const isPure = c.hhi < 0.15 && sellCount === 0;
    const isActive = uniqueBuyers >= 5 && c.creatorSells === 0;
    const ageOk = ageSec >= 20 && ageSec <= 600;
    const qualifies = tradeCount >= 5 && (isPure || isActive);

    results.push({
      mint: c.mint, symbol: c.symbol, name: c.name, ageSec: Math.round(ageSec),
      hhi: c.hhi, tradeCount, sellCount, uniqueBuyers,
      creatorSells: c.creatorSells, bundledSupply: c.bundledSupply,
      recycledDeployer: c.recycledDeployer, fakeMomentum: c.fakeMomentum,
      gate: isPure ? 'PURE_ORGANIC' : (isActive ? 'ACTIVE_ORGANIC' : 'NONE'),
      reason: isPure ? `HHI=${c.hhi.toFixed(2)}, 0 sells` : (isActive ? `${uniqueBuyers} buyers, 0 creator sells` : 'N/A'),
      alerted: isAlerted,
    });

    if (qualifies) {
      qualified++;
      if (isPure) pureCount++; else activeCount++;
      if (isAlerted) alertedCount++;
    }
  }

  // ── Step 5: Report ──────────────────────────────────────────────────────
  console.log('═'.repeat(55));
  console.log('📊 RESULTS: TWO-GATE SYSTEM AUDIT (24h)');
  console.log('═'.repeat(55));
  console.log();
  console.log(`   Tokens scanned:          ${docs.length}`);
  console.log(`   Pre-filter survivors:    ${candidates.length}`);
  console.log(`   ────────────────────────────────────`);
  console.log(`   Two-Gate QUALIFIED:      ${qualified}`);
  console.log(`     ├─ Pure Organic:        ${pureCount}`);
  console.log(`     └─ Active Organic:      ${activeCount}`);
  console.log();
  console.log(`   Alerted (safe_early):    ${alertedCount}`);
  console.log(`   ❌ MISSED (no alert):     ${qualified - alertedCount}`);
  console.log();

  const missRate = qualified > 0 ? ((qualified - alertedCount) / qualified * 100).toFixed(1) : '0.0';
  console.log(`   📉 MISS RATE:             ${missRate}%`);
  console.log();

  // ── Show ALL results in a compact table ──────────────────────────────────
  console.log('═'.repeat(55));
  console.log('📋 ALL CANDIDATES EVALUATED');
  console.log('═'.repeat(55));
  console.log();
  console.log(`${'SYM'.padEnd(6)} ${'HHI'.padStart(6)} ${'TRD'.padStart(4)} ${'SLL'.padStart(4)} ${'BUY'.padStart(4)} ${'cSell'.padStart(5)} ${'GATE'.padEnd(16)} ${'ALERT'.padStart(5)} ${'AGE'.padStart(5)}`);
  console.log('─'.repeat(60));

  for (const r of results) {
    const gateStr = r.gate.padEnd(16);
    const alertedStr = r.alerted ? '✅' : '❌';
    const qual = r.gate !== 'NONE' && r.tradeCount >= 5;
    const prefix = qual ? (r.alerted ? '🟢' : '🔴') : '  ';
    console.log(`${prefix}${r.symbol.slice(0,5).padEnd(5)} ${r.hhi.toFixed(3).padStart(6)} ${String(r.tradeCount).padStart(4)} ${String(r.sellCount).padStart(4)} ${String(r.uniqueBuyers).padStart(4)} ${String(r.creatorSells).padStart(5)} ${gateStr} ${alertedStr} ${String(r.ageSec).padStart(4)}s`);
  }
  console.log();

  // ── Missed signals detail ────────────────────────────────────────────────
  const missed = results.filter(r => (r.gate === 'PURE_ORGANIC' || r.gate === 'ACTIVE_ORGANIC') && r.tradeCount >= 5 && !r.alerted);
  if (missed.length > 0) {
    console.log('═'.repeat(55));
    console.log(`🔴 MISSED SIGNALS (${missed.length}):`);
    console.log('═'.repeat(55));
    for (const m of missed) {
      console.log(`   ${m.symbol} | ${m.gate} | HHI=${m.hhi.toFixed(3)} | trades=${m.tradeCount} sells=${m.sellCount} buyers=${m.uniqueBuyers}`);
      console.log(`   Mint: ${m.mint}`);
      console.log(`   bundle=${m.bundledSupply.toFixed(2)} deployer=${m.recycledDeployer} fakeMom=${m.fakeMomentum.toFixed(2)} age=${m.ageSec}s`);
      console.log();
    }
  }

  // ── Diagnostic ───────────────────────────────────────────────────────────
  console.log('═'.repeat(55));
  console.log('📋 DIAGNOSTIC');
  console.log('═'.repeat(55));
  if (qualified === 0) {
    console.log('   ⚠️  0 tokens qualified for Two-Gate in 24h window.');
    console.log('   At expected ~0.54/hr, that is ~13 qualifiers/24h.');
    console.log('   With 100-token sample, seeing 0 is plausible if sampling missed the window.');
  } else if (qualified - alertedCount === 0) {
    console.log('   ✅ 0 missed signals. System is catching everything.');
  } else {
    console.log(`   ⚠️  ${qualified - alertedCount} missed signal(s). Review root causes above.`);
  }

  await mongoose.disconnect();
  console.log('\n✅ Done.');
}

main().catch(err => { console.error('❌', err); process.exit(1); });
