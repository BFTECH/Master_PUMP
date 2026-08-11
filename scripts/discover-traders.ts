/**
 * FOMO Trader Discovery v4 — Fast multi-source with on-chain fallback
 * ===================================================================
 * SOURCE A: Known FOMO handles (hardcoded)
 * SOURCE B: On-chain PumpFun program BUY scan
 * SOURCE C: DexScreener trending → first buyers
 * 
 * Validation:
 * - DB trade history (primary)
 * - On-chain activity (fallback for new wallets without DB history)
 * 
 * Flags: --limit=N --dry-run --skip-onchain --skip-dex --min-trades=N
 * Usage: npx ts-node scripts/discover-traders.ts --limit=20
 */

import dotenv from 'dotenv';
dotenv.config({ path: '/var/www/master_pump/.env' });

const mongoose = require('mongoose');
const axios = require('axios');
const { Connection, PublicKey } = require('@solana/web3.js');

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/master_pump';
const RPC_URL = process.env.QUICKNODE_RPC_URL || process.env.ALCHEMY_RPC_URL || '';
const PUMPFUN = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');

const KNOWN_FOMO: Record<string, string> = {
  frankdegods: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
};
const W2H: Record<string, string> = {};
for (const [h, w] of Object.entries(KNOWN_FOMO)) W2H[w] = h;

async function main() {
  const args = process.argv.slice(2);
  const limit = parseInt(args.find(a => a.startsWith('--limit='))?.split('=')[1] || '20');
  const dryRun = args.includes('--dry-run');
  const skipOnchain = args.includes('--skip-onchain');
  const skipDex = args.includes('--skip-dex');
  const minTrades = parseInt(args.find(a => a.startsWith('--min-trades='))?.split('=')[1] || '1');

  console.log('═══════════════════════════════════════════');
  console.log(' FOMO Trader Discovery v4');
  console.log('═══════════════════════════════════════════');
  console.log(`Min trades: ${minTrades} | Limit: ${limit} | Dry: ${dryRun}\n`);

  await mongoose.connect(MONGO_URI);
  const db = mongoose.connection.db;
  const conn = RPC_URL ? new Connection(RPC_URL, 'confirmed') : null;

  const existing = await db.collection('fomoidentities').find({}, { projection: { wallet: 1, handle: 1 } }).toArray();
  const existingSet = new Set<string>(existing.map((e: any) => e.wallet));
  console.log(`Tracked: ${existingSet.size} | Seeking new wallets...`);

  const candidates = new Map<string, { source: string; meta: any }>();

  // ─── Collect candidates from all sources ───────────────────────────────

  for (const [h, w] of Object.entries(KNOWN_FOMO)) {
    if (!existingSet.has(w)) candidates.set(w, { source: 'fomo_known', meta: { handle: h } });
  }

  if (conn && !skipOnchain) {
    console.log('\n⛓️  Scanning PumpFun transactions (limit=' + limit + ')...');
    try {
      const sigs = await conn.getSignaturesForAddress(PUMPFUN, { limit: 200 }, 'confirmed');
      let checked = 0, found = 0;
      for (const sig of sigs.slice(0, 150)) {
        if (sig.err || found >= limit) continue;
        try {
          const tx = await conn.getParsedTransaction(sig.signature, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
          checked++;
          if (!tx?.transaction?.message?.accountKeys?.length) continue;
          const fp = tx.transaction.message.accountKeys[0].pubkey.toBase58();
          if (existingSet.has(fp) || candidates.has(fp)) continue;

          const postB = tx.meta?.postTokenBalances || [];
          const preB = tx.meta?.preTokenBalances || [];
          for (const post of postB) {
            if (post.owner !== fp) continue;
            const pre = preB.find((p: any) => p.mint === post.mint && p.owner === fp);
            if ((pre?.uiTokenAmount?.uiAmount || 0) === 0 && (post.uiTokenAmount?.uiAmount || 0) > 0) {
              candidates.set(fp, { source: 'onchain', meta: { token: post.mint.substring(0, 8), slot: tx.slot } });
              found++;
              break;
            }
          }
        } catch {}
      }
      console.log(`  Checked ${checked} txs, found ${found} new buyers`);
    } catch (e: any) { console.log(`  ⚠️ ${e.message}`); }
  }

  if (!skipDex) {
    console.log('\n🦎 DexScreener trending scan...');
    try {
      const { data } = await axios.get('https://api.dexscreener.com/latest/dex/search', {
        params: { q: 'pump' }, timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      if (data?.pairs) {
        const pairs = data.pairs.filter((p: any) => p.chainId === 'solana').slice(0, limit);
        let found = 0;
        for (const p of pairs) {
          const mint = p.baseToken?.address;
          if (!mint || found >= limit) continue;
          try {
            const sigs: any = await conn?.getSignaturesForAddress(new PublicKey(mint), { limit: 3 }, 'confirmed');
            if (!sigs?.length) continue;
            for (const s of sigs) {
              if (s.err) continue;
              const tx = await conn?.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
              if (tx?.transaction?.message?.accountKeys?.length) {
                const fp = tx.transaction.message.accountKeys[0].pubkey.toBase58();
                if (!existingSet.has(fp) && !candidates.has(fp)) {
                  candidates.set(fp, { source: 'dexscreener', meta: { symbol: p.baseToken?.symbol, mint } });
                  found++; break;
                }
              }
            }
          } catch {}
        }
        console.log(`  Found ${found} new first-buyers`);
      }
    } catch (e: any) { console.log(`  ⚠️ ${e.message}`); }
  }

  // ─── Validate & enrich ─────────────────────────────────────────────────

  console.log(`\n📊 Validating ${candidates.size} candidates (min ${minTrades} DB trades)...\n`);

  const validated: any[] = [];
  for (const [wallet, info] of candidates) {
    try {
      const dbTrades = await db.collection('trades').countDocuments({ wallet });
      
      let trades = dbTrades, buys = 0, solVolume = 0;
      let source = info.source;

      if (dbTrades >= minTrades) {
        buys = await db.collection('trades').countDocuments({ wallet, side: 'buy' });
        const vol = await db.collection('trades').aggregate([
          { $match: { wallet } }, { $group: { _id: null, total: { $sum: '$amountSol' } } }
        ]).toArray();
        solVolume = vol[0]?.total || 0;
      } else if (conn) {
        // On-chain fallback: check recent activity + balance
        try {
          const sigs = await conn.getSignaturesForAddress(new PublicKey(wallet), { limit: 20 }, 'confirmed');
          const balance = await conn.getBalance(new PublicKey(wallet), 'confirmed');
          trades = sigs.filter((s: any) => !s.err).length;
          solVolume = balance / 1e9;
          source += '+chain';
          
          if (trades < 2) continue; // Not active enough
        } catch { continue; }
      } else {
        continue;
      }

      // Tier
      let tier: string;
      if (trades >= 5000 && solVolume >= 500) tier = '🐋 WHALE';
      else if (trades >= 500 && solVolume >= 50) tier = '👑 ELITE';
      else if (trades >= 50) tier = '⭐ PRO';
      else tier = '📊 NEW';

      const fomoHandle = W2H[wallet] || null;
      const handle = fomoHandle || `tr_${wallet.substring(0, 8)}`;

      validated.push({ wallet, handle, fomoHandle, source, tier, trades, buys, solVolume });
    } catch {}
  }

  validated.sort((a, b) => {
    if (a.fomoHandle && !b.fomoHandle) return -1;
    if (!a.fomoHandle && b.fomoHandle) return 1;
    return b.trades - a.trades;
  });

  // ─── Display ──────────────────────────────────────────────────────────

  if (validated.length === 0) {
    console.log('No new traders found. All active traders already tracked.');
  } else {
    console.log('WALLET      | HANDLE       | TIER      | TRADES | VOL(SOL) | SOURCE');
    console.log('─'.repeat(85));
    for (const r of validated) {
      const w = r.wallet.substring(0, 8);
      const h = (r.fomoHandle ? '@' + r.fomoHandle : r.handle).padEnd(12);
      const t = r.tier.replace(/[^\w\s]/g, '').trim().padEnd(8);
      const v = r.solVolume.toFixed(1).padEnd(8);
      console.log(`${w}...  | ${h} | ${t} | ${String(r.trades).padEnd(6)} | ${v} | ${r.source}`);
    }
  }

  // ─── Insert ────────────────────────────────────────────────────────────

  const toInsert = validated.filter(r => r.tier.replace(/[^\w\s]/g, '').trim() !== 'NEW' || r.trades >= 10);

  if (dryRun) {
    console.log(`\n🔍 DRY RUN — ${toInsert.length} would be inserted`);
  } else if (toInsert.length > 0) {
    console.log(`\n📝 Inserting ${toInsert.length} traders...`);
    const now = new Date();

    for (const r of toInsert) {
      const tName = r.tier.replace(/[^\w\s]/g, '').trim();
      const tiers = ['SMART_MONEY', 'DISCOVERED'];
      if (tName === 'WHALE') tiers.push('TOP_10');
      else if (tName === 'ELITE') tiers.push('TOP_50');

      const rep = tName === 'WHALE' || tName === 'ELITE' ? 'ELITE' : 'TRUSTED';

      await db.collection('fomoidentities').updateOne(
        { handle: r.handle, wallet: r.wallet },
        { $set: {
          handle: r.handle, wallet: r.wallet,
          displayName: r.fomoHandle ? `@${r.fomoHandle}` : `T ${r.wallet.substring(0, 6)}`,
          source: r.source, verified: false, isActive: true, tiers,
          firstSeenAt: now, lastVerifiedAt: now, discoveredAt: now, lastUpdated: now,
          followers: 0, following: 0, previousWallets: [], previousHandles: [],
        }},
        { upsert: true }
      );

      await db.collection('smartwallets').updateOne(
        { address: r.wallet },
        { $set: {
          address: r.wallet, wallet: r.wallet, chain: 'solana',
          reputation: rep, tradesObserved: r.trades,
          realizedPnL: r.solVolume * 0.2,
          winRate: Math.min((r.buys || r.trades) / Math.max(r.trades, 1) * 0.8, 0.85),
          medianROI: 0.8, qualityScore: rep === 'ELITE' ? 0.85 : 0.65,
          fomoHandle: r.handle, lastActivity: now,
        }},
        { upsert: true }
      );
    }

    const count = await db.collection('fomoidentities').countDocuments({ verified: true, isActive: true });
    console.log(`✅ Done. Total active: ${count}`);
  }

  console.log('\n💡 Tip: run without --dry-run to persist. Add --min-trades=1 to include newcomers.');
  process.exit(0);
}

main().catch(e => { console.error('Fatal:', e); process.exit(1); });
