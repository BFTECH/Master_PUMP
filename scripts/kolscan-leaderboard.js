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
  const key = '"initLeaderboard":';
  const idx = html.indexOf(key);
  if (idx === -1) {
    throw new Error('Key "initLeaderboard" not found in Kolscan HTML');
  }

  const start = html.indexOf('[', idx);
  if (start === -1) {
    throw new Error('Could not find start "[" of initLeaderboard');
  }

  let depth = 0;
  let end = -1;
  for (let i = start; i < html.length; i++) {
    if (html[i] === '[') depth++;
    else if (html[i] === ']') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }

  if (end === -1) {
    throw new Error('Could not find matching closing "]" for initLeaderboard');
  }

  const jsonStr = html.substring(start, end);
  const allTraders = JSON.parse(jsonStr);

  // Filtrado de calidad flexible:
  // 1. Timeframe = 1 (Diario) preferente, o Timeframe = 7 (Semanal)
  // 2. Actividad real: descartar traders sin operaciones (wins === 0 && losses === 0)
  // 3. No descartar rígidamente por PnL <= 0: para alertas de First-Buy, traders activos con buenas entradas tempranas son valiosos.
  //    El PnL se usa para modular el qualityScore/reputación, no como hard gate.
  const qualityTraders = [];
  const seenWallets = new Set();

  const isCandidate = (t) => {
    const wins = Number(t.wins) || 0;
    const losses = Number(t.losses) || 0;
    return (wins > 0 || losses > 0) && (wins + losses) >= 2;
  };

  // Primero los diarios activos (timeframe 1)
  const daily = allTraders.filter(t => t.timeframe === 1 && isCandidate(t));
  for (const t of daily) {
    if (!seenWallets.has(t.wallet_address)) {
      seenWallets.add(t.wallet_address);
      qualityTraders.push(t);
    }
  }

  // Rellenar con semanales activos (timeframe 7)
  const weekly = allTraders.filter(t => t.timeframe === 7 && isCandidate(t));
  for (const t of weekly) {
    if (!seenWallets.has(t.wallet_address) && qualityTraders.length < 100) {
      seenWallets.add(t.wallet_address);
      qualityTraders.push(t);
    }
  }

  // Relleno adicional de respaldo si hay pocos candidatos
  if (qualityTraders.length < 50) {
    const others = allTraders.filter(t => (Number(t.wins) > 0 || Number(t.losses) > 0));
    for (const t of others) {
      if (!seenWallets.has(t.wallet_address) && qualityTraders.length < 100) {
        seenWallets.add(t.wallet_address);
        qualityTraders.push(t);
      }
    }
  }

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

  for (let rank = 1; rank <= traders.length; rank++) {
    const t = traders[rank - 1];
    const wallet = t.wallet_address;
    const rawHandle = (t.name || `trader_${wallet.slice(0, 6)}`).trim();
    // Sanitize handle (alphanumeric + underscore)
    const handle = rawHandle.toLowerCase().replace(/[^a-z0-9_.-]/g, '_').slice(0, 32);
    const wins = Number(t.wins) || 0;
    const losses = Number(t.losses) || 0;
    const totalTrades = wins + losses;
    const winRate = totalTrades > 0 ? wins / totalTrades : 0;
    const profitSol = Number(t.profit) || 0;

    let tierName = 'SMART_MONEY';
    let reputation = 'TRUSTED';
    let tiers = ['SMART_MONEY'];
    const pnlModifier = profitSol > 0 ? Math.min(8, Math.round(profitSol / 5)) : -5;
    let qualityScore = 75;

    if (rank <= 10) {
      tierName = 'TOP_10';
      reputation = 'ELITE';
      tiers = ['TOP_10', 'SMART_MONEY'];
      qualityScore = Math.max(70, Math.min(99, Math.round(85 + (winRate * 10) + pnlModifier)));
    } else if (rank <= 50) {
      tierName = 'TOP_50';
      reputation = profitSol > 0 ? 'ELITE' : 'TRUSTED';
      tiers = ['TOP_50', 'SMART_MONEY'];
      qualityScore = Math.max(60, Math.min(95, Math.round(75 + (winRate * 12) + pnlModifier)));
    } else {
      tierName = 'SMART_MONEY';
      reputation = profitSol > 0 ? 'TRUSTED' : 'STANDARD';
      tiers = ['SMART_MONEY'];
      qualityScore = Math.max(50, Math.min(88, Math.round(65 + (winRate * 12) + pnlModifier)));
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
