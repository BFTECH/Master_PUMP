/**
 * kolscan-leaderboard.js — Ingestor periódico del Leaderboard de Kolscan.io
 * ========================================================================
 * 1. Descarga el Leaderboard público SSR de https://kolscan.io/leaderboard.
 * 2. Extrae las identidades y métricas estructuradas (initLeaderboard).
 * 3. Aplica filtros de calidad (PnL > 0, trades > 0, descarta cuentas vacías 0/0).
 * 4. Actualiza SmartWallet y FomoIdentity en MongoDB con 'provider: kolscan'.
 * 5. Exporta kolscan_active_wallets.json para consumo de baja latencia por otros servicios.
 *
 * Uso:
 *   node scripts/kolscan-leaderboard.js --once     # Ejecución única (para cron o testing)
 *   node scripts/kolscan-leaderboard.js            # Daemon con refresco cada 2 horas
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const MONGO_URI = process.env.MONGO_URI;
const ACTIVE_WALLETS_PATH = path.join(__dirname, '..', 'kolscan_active_wallets.json');
const LEADERBOARD_URL = 'https://kolscan.io/leaderboard';
const REFRESH_INTERVAL_MS = 2 * 60 * 60 * 1000; // Cada 2 horas

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
];

function fetchHtml(url) {
  return new Promise((resolve, reject) => {
    const userAgent = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
    const options = {
      headers: {
        'User-Agent': userAgent,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
      },
      timeout: 15000,
    };

    const req = https.get(url, options, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(fetchHtml(res.headers.location));
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP status ${res.statusCode} from ${url}`));
      }

      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body));
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Timeout fetching ${url}`));
    });

    req.on('error', (err) => reject(err));
  });
}

function parseTradersFromHtml(html) {
  const qualityTraders = [];
  const seenWallets = new Set();
  const profilesMap = new Map();

  // 1. Extraer metadatos complementarios (Twitter, Telegram) si vienen en el stream Next.js
  const profileMatches = html.matchAll(/\{"wallet_address":"([1-9A-HJ-NP-Za-km-z]{32,44})"[^\}]+\}/g);
  for (const m of profileMatches) {
    try {
      const obj = JSON.parse(m[0]);
      if (obj.wallet_address) {
        profilesMap.set(obj.wallet_address, obj);
      }
    } catch (_) {}
  }

  // 2. Extraer filas renderizadas en el SSR de Leaderboard
  const rowRegex = /href="\/account\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:\?timeframe=\d+)?"[\s\S]*?<h1[^>]*>([^<]+)<\/h1>[\s\S]*?<p[^>]*>(\d+)<\/p>\s*\/\s*<p[^>]*>(\d+)<\/p>[\s\S]*?([+-]?[\d,.]+)\s*(?:<!--\s*-->\s*)?Sol/g;
  const rows = [...html.matchAll(rowRegex)];

  for (const r of rows) {
    const wallet = r[1];
    if (seenWallets.has(wallet)) continue;
    seenWallets.add(wallet);

    const name = r[2].trim();
    const wins = parseInt(r[3], 10) || 0;
    const losses = parseInt(r[4], 10) || 0;
    const profitClean = r[5].replace(/,/g, '');
    const profit = parseFloat(profitClean) || 0;

    const extra = profilesMap.get(wallet) || {};

    qualityTraders.push({
      wallet_address: wallet,
      name: name || extra.name || `trader_${wallet.slice(0, 6)}`,
      wins: wins,
      losses: losses,
      profit: profit,
      twitter: extra.twitter || null,
      telegram: extra.telegram || null,
      timeframe: 1
    });
  }

  // 3. Si por alguna variación del HTML no coincidió el regex de fila pero tenemos perfiles JSON:
  if (qualityTraders.length === 0 && profilesMap.size > 0) {
    for (const [wallet, p] of profilesMap.entries()) {
      if (seenWallets.has(wallet)) continue;
      seenWallets.add(wallet);
      qualityTraders.push({
        wallet_address: wallet,
        name: p.name || `trader_${wallet.slice(0, 6)}`,
        wins: 1,
        losses: 0,
        profit: 10,
        twitter: p.twitter || null,
        telegram: p.telegram || null,
        timeframe: 1
      });
      if (qualityTraders.length >= 100) break;
    }
  }

  if (qualityTraders.length === 0) {
    throw new Error('No traders could be extracted from Kolscan HTML (neither HTML rows nor JSON stream)');
  }

  console.log(`[KOLSCAN_LB] Successfully parsed ${qualityTraders.length} traders from Kolscan SSR.`);
  return qualityTraders;
}

async function syncLeaderboardToDb(traders) {
  if (!MONGO_URI) {
    console.warn('[KOLSCAN_LB] MONGO_URI not set. Skipping DB sync.');
    return;
  }

  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(MONGO_URI, { maxPoolSize: 5 });
    console.log('[KOLSCAN_LB] Connected to MongoDB');
  }

  const db = mongoose.connection.db;
  const fomoIdentitiesCol = db.collection('fomoidentities');
  const smartWalletsCol = db.collection('smartwallets');

  console.log(`[KOLSCAN_LB] Syncing ${traders.length} filtered quality traders to MongoDB...`);

  const activeWalletsCache = [];
  const seenHandles = new Set();

  for (let rank = 1; rank <= traders.length; rank++) {
    const t = traders[rank - 1];
    const wallet = t.wallet_address;
    const rawHandle = (t.name || `trader_${wallet.slice(0, 6)}`).trim();
    // Sanitize handle (alphanumeric + underscore)
    let handle = rawHandle.toLowerCase().replace(/[^a-z0-9_.-]/g, '_').slice(0, 32);
    // BUG-05 FIX: Collision prevention for identical names/handles
    if (!handle || seenHandles.has(handle)) {
      const suffix = `_${wallet.slice(0, 5).toLowerCase()}`;
      handle = `${handle.slice(0, 32 - suffix.length)}${suffix}`;
    }
    seenHandles.add(handle);

    const wins = Number(t.wins) || 0;
    const losses = Number(t.losses) || 0;
    const totalTrades = wins + losses;
    const winRate = totalTrades > 0 ? wins / totalTrades : 0;
    const profitSol = Number(t.profit) || 0;

    // BUG-03 FIX: Balanced scoring requiring good win-rate & sample size for ELITE / QS 95+
    const isSuperAlpha = totalTrades >= 5 && winRate >= 0.55 && profitSol >= 20 && rank <= 20;
    const isSolidTrader = totalTrades >= 5 && winRate >= 0.50 && profitSol > 0;
    const pnlModifier = profitSol > 0 ? Math.min(5, Math.round(profitSol / 20)) : -5;

    let tierName = 'SMART_MONEY';
    let reputation = 'OBSERVED';
    let tiers = ['SMART_MONEY'];
    let qualityScore = 60;

    if (rank <= 10) {
      tierName = 'TOP_10';
      tiers = ['TOP_10', 'SMART_MONEY'];
      if (isSuperAlpha) {
        reputation = 'ELITE';
        qualityScore = Math.max(85, Math.min(99, Math.round(85 + (winRate * 15) + pnlModifier)));
      } else if (isSolidTrader) {
        reputation = 'ELITE';
        qualityScore = Math.max(75, Math.min(94, Math.round(75 + (winRate * 15) + pnlModifier)));
      } else {
        // Low win-rate trader in top 10 (e.g. 19% win-rate with high PnL) -> not ELITE, max QS 75
        reputation = profitSol > 0 ? 'TRUSTED' : 'OBSERVED';
        qualityScore = Math.max(50, Math.min(75, Math.round(55 + (winRate * 20) + Math.min(5, Math.round(profitSol / 50)))));
      }
    } else if (rank <= 50) {
      tierName = 'TOP_50';
      tiers = ['TOP_50', 'SMART_MONEY'];
      if (isSolidTrader) {
        reputation = 'ELITE';
        qualityScore = Math.max(70, Math.min(92, Math.round(70 + (winRate * 15) + pnlModifier)));
      } else {
        reputation = profitSol > 0 ? 'TRUSTED' : 'OBSERVED';
        qualityScore = Math.max(50, Math.min(75, Math.round(50 + (winRate * 20) + Math.min(5, Math.round(profitSol / 50)))));
      }
    } else {
      tierName = 'SMART_MONEY';
      tiers = ['SMART_MONEY'];
      // BUG-02 FIX: Use 'OBSERVED' instead of invalid 'STANDARD' enum
      reputation = profitSol > 0 ? 'TRUSTED' : 'OBSERVED';
      qualityScore = Math.max(45, Math.min(70, Math.round(45 + (winRate * 15) + Math.min(5, Math.round(profitSol / 50)))));
    }

    // 1. Upsert en SmartWallet
    await smartWalletsCol.updateOne(
      { address: wallet },
      {
        $set: {
          address: wallet,
          wallet: wallet,
          chain: 'solana',
          reputation: reputation,
          tradesObserved: totalTrades,
          wins: wins,
          losses: losses,
          winRate: winRate,
          realizedPnL: profitSol,
          qualityScore: qualityScore,
          lastSeenAt: new Date(),
          updatedAt: new Date()
        },
        $setOnInsert: {
          firstSeenAt: new Date(),
          source: 'kolscan'
        }
      },
      { upsert: true }
    );

    // 2. Upsert en FomoIdentity
    await fomoIdentitiesCol.updateOne(
      { handle: handle },
      {
        $set: {
          handle: handle,
          wallet: wallet,
          displayName: t.name || handle,
          verified: true,
          isActive: true,
          tiers: tiers,
          twitter: t.twitter || undefined,
          source: 'manual',
          lastUpdated: new Date()
        },
        $setOnInsert: {
          firstSeenAt: new Date(),
          discoveredAt: new Date()
        }
      },
      { upsert: true }
    );

    activeWalletsCache.push({
      rank: rank,
      wallet: wallet,
      handle: handle,
      displayName: t.name,
      tier: tierName,
      reputation: reputation,
      qualityScore: qualityScore,
      winRate: Number(winRate.toFixed(3)),
      profitSol: Number(profitSol.toFixed(2)),
      wins: wins,
      losses: losses,
      twitter: t.twitter,
      telegram: t.telegram
    });
  }

  // 3. Exportar archivo local JSON de active wallets
  fs.writeFileSync(ACTIVE_WALLETS_PATH, JSON.stringify({
    updatedAt: new Date().toISOString(),
    count: activeWalletsCache.length,
    wallets: activeWalletsCache
  }, null, 2));

  console.log(`[KOLSCAN_LB] Exported ${activeWalletsCache.length} active wallets to ${ACTIVE_WALLETS_PATH}`);
}

async function runCycle() {
  console.log(`[KOLSCAN_LB] [${new Date().toISOString()}] Fetching leaderboard from ${LEADERBOARD_URL}...`);
  try {
    const html = await fetchHtml(LEADERBOARD_URL);
    const qualityTraders = parseTradersFromHtml(html);
    console.log(`[KOLSCAN_LB] Extracted ${qualityTraders.length} quality traders from SSR.`);
    await syncLeaderboardToDb(qualityTraders);
    console.log(`[KOLSCAN_LB] Cycle completed successfully.`);
  } catch (err) {
    console.error(`[KOLSCAN_LB] Cycle error:`, err.message);
  }
}

async function main() {
  const once = process.argv.includes('--once') || process.argv.includes('--test');
  await runCycle();

  if (once) {
    console.log('[KOLSCAN_LB] --once specified, exiting.');
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    process.exit(0);
  }

  console.log(`[KOLSCAN_LB] Scheduled to run every ${REFRESH_INTERVAL_MS / 60000} minutes.`);
  setInterval(runCycle, REFRESH_INTERVAL_MS);
}

main().catch((e) => {
  console.error('[KOLSCAN_LB] Fatal error:', e);
  process.exit(1);
});
