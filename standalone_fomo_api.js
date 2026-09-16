/**
 * Standalone FOMO Browser Resolution API
 * 
 * Runs independently of PM2. Exposes port 3005 for the Tampermonkey
 * fomo-resolver.js userscript to POST wallet resolutions.
 * 
 * Usage: node standalone_fomo_api.js
 */

require('dotenv').config({ path: '/var/www/master_pump/.env' });
const mongoose = require('mongoose');
const http = require('http');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ─── GeckoTerminal snapshot capture (V2 backtest) ────────────────────────────
// Captures the recent /pools + /trades for a token AT INGESTION TIME, before
// they scroll off page 1, so the attribution backtest can be re-run offline.
// Rate-limited (2.5s per request) and deduplicated per token (60s cache).
const GT_BASE = 'https://api.geckoterminal.com/api/v2/networks/solana';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

let gtQueue = Promise.resolve();
const tokenSnapCache = new Map(); // token → { at, snapshot }

// Bound the snapshot cache to avoid unbounded heap growth (OOM). The dedup
// only needs ~60s freshness, but we keep a small 5-min buffer plus a hard cap.
const SNAP_CACHE_TTL_MS = 5 * 60 * 1000;
const SNAP_CACHE_MAX = 20;

function pruneTokenSnapCache() {
  const now = Date.now();
  for (const [token, entry] of tokenSnapCache) {
    if (now - entry.at > SNAP_CACHE_TTL_MS) tokenSnapCache.delete(token);
  }
  while (tokenSnapCache.size > SNAP_CACHE_MAX) {
    let oldestToken = null;
    let oldestAt = Infinity;
    for (const [token, entry] of tokenSnapCache) {
      if (entry.at < oldestAt) { oldestAt = entry.at; oldestToken = token; }
    }
    if (oldestToken === null) break;
    tokenSnapCache.delete(oldestToken);
  }
}

function gtDelay() {
  gtQueue = gtQueue.then(() => new Promise((r) => setTimeout(r, 2500)));
  return gtQueue;
}

function tradedToken(swap) {
  const a = swap.inTokenAddress;
  const b = swap.outTokenAddress;
  if (a === SOL_MINT || a === USDC_MINT) return (b === SOL_MINT || b === USDC_MINT) ? null : b;
  if (b === SOL_MINT || b === USDC_MINT) return a;
  return a; // token<->token: use the input leg as the traded token
}

async function captureTokenSnapshot(token) {
  pruneTokenSnapCache();
  const cached = tokenSnapCache.get(token);
  if (cached && Date.now() - cached.at < 60000) return cached.snapshot;

  await gtDelay();
  let pools = [];
  try {
    const p = await axios.get(`${GT_BASE}/tokens/${token}/pools?page=1`, { timeout: 10000 });
    pools = (p.data?.data || [])
      .slice(0, 4)
      .map((x) => x.attributes?.address || (x.id || '').replace('solana_', ''))
      .filter(Boolean);
  } catch (e) { pools = []; }

  const trades = [];
  for (const pool of pools.slice(0, 2)) {
    await gtDelay();
    try {
      const t = await axios.get(`${GT_BASE}/pools/${pool}/trades?page=1`, { timeout: 10000 });
      for (const x of (t.data?.data || [])) {
        if (!x.attributes?.tx_hash) continue;
        trades.push({
          txHash: x.attributes.tx_hash,
          pool,
          fromToken: x.attributes.from_token_address,
          toToken: x.attributes.to_token_address,
          fromAmount: Number(x.attributes.from_token_amount) || 0,
          toAmount: Number(x.attributes.to_token_amount) || 0,
          blockTimestamp: new Date(x.attributes.block_timestamp).getTime(),
        });
      }
    } catch (e) { /* keep going */ }
  }

  const snapshot = { pools, trades, capturedAt: new Date() };
  tokenSnapCache.set(token, { at: Date.now(), snapshot });
  return snapshot;
}

async function captureSnapshotsForSwaps(FomoTradeEvent, swaps) {
  const byToken = new Map(); // token → [fomoId]
  for (const s of swaps) {
    const t = tradedToken(s);
    if (!t) continue;
    if (!byToken.has(t)) byToken.set(t, []);
    byToken.get(t).push(s.id);
  }

  for (const [token, ids] of byToken) {
    try {
      const snapshot = await captureTokenSnapshot(token);
      if (snapshot.trades.length > 0 || snapshot.pools.length > 0) {
        await FomoTradeEvent.updateMany(
          { fomoId: { $in: ids } },
          { $set: { gtSnapshot: snapshot } }
        );
        console.log(`[STANDALONE] 📸 GT snapshot for ${token.slice(0, 8)}: ${snapshot.pools.length} pools / ${snapshot.trades.length} trades (${ids.length} events)`);
      }
    } catch (e) {
      console.error(`[STANDALONE] snapshot capture error for ${token}:`, e.message);
    }
  }
}

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log('[STANDALONE] MongoDB connected');

  // Use the existing compiled modules
  const { BrowserResolutionReceiver } = require('./dist/engines/fomo/BrowserResolutionReceiver');
  // BrowserResolutionReceiver already imports FomoWatchlist, so model is registered.
  // Access it directly from mongoose registry.
  const FomoWatchlist = mongoose.model('FomoWatchlist');

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204); res.end(); return;
    }

    const url = req.url || '';

    // GET /api/fomo/identity-resolution/next — returns next unresolved handle
    if (req.method === 'GET' && url.startsWith('/api/fomo/identity-resolution/next')) {
      try {
        const entry = await FomoWatchlist.findOne({ identityStatus: 'unresolved' }).sort({ createdAt: 1 });
        if (!entry) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ handle: null, message: 'All handles resolved!' }));
          console.log('[STANDALONE] GET /next → All resolved!');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ 
            handle: entry.handle, 
            profileUrl: `https://fomo.family/profile/${entry.handle}` 
          }));
          console.log(`[STANDALONE] GET /next → @${entry.handle}`);
        }
      } catch (e) {
        console.error('[STANDALONE] /next error:', e.message);
        res.writeHead(500);
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // GET /api/fomo/top-traders — curated Top Traders (single source of truth:
    // SignalSourceModeConfig in Mongo). The scraper pulls this so priority
    // passes always crawl these handles, independent of the 24h leaderboard.
    if (req.method === 'GET' && url.startsWith('/api/fomo/top-traders')) {
      try {
        const doc = await mongoose.connection.db
          .collection('signalsourcemodeconfigs')
          .findOne({ key: 'signal_source_mode' });
        const topTraders = (doc?.topTraders || [])
          .map((h) => String(h).trim().toLowerCase().replace(/^@+/, ''))
          .filter(Boolean);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ topTraders }));
      } catch (e) {
        console.error('[STANDALONE] /top-traders error:', e.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ topTraders: [] }));
      }
      return;
    }

    // GET /api/fomo/work-set-config — bot-configurable work-set limit for the
    // scraper (50|80|100 → crawl only the 24h leaderboard top-N; null → off).
    // Written by the Telegram bot (Settings → Work Set) into SystemConfig.
    if (req.method === 'GET' && url.startsWith('/api/fomo/work-set-config')) {
      try {
        const doc = await mongoose.connection.db
          .collection('systemconfigs')
          .findOne({ key: 'pulse_config' });
        const raw = doc && doc.fomoWorkSetLimit;
        const workSetLimit = (raw === 50 || raw === 80 || raw === 100) ? raw : null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ workSetLimit }));
      } catch (e) {
        console.error('[STANDALONE] /work-set-config error:', e.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ workSetLimit: null }));
      }
      return;
    }

    // GET /api/fomo/identity-resolution-img?handle=X&wallet=Y — receives wallet via <img> tag GET to bypass CSP
    if (req.method === 'GET' && url.startsWith('/api/fomo/identity-resolution-img')) {
      try {
        const parsedUrl = new URL(url, 'http://localhost:3005');
        const handle = parsedUrl.searchParams.get('handle');
        const wallet = parsedUrl.searchParams.get('wallet');
        if (handle && wallet) {
          const payload = {
            handle,
            wallet,
            source: 'FOMO_BROWSER',
            evidence: { endpoint: 'prod-api.fomo.family/v2/users/', field: 'responseObject.address' }
          };
          console.log(`[STANDALONE] GET /resolution-img ← @${handle} wallet=${wallet.substring(0,12)}...`);
          await BrowserResolutionReceiver.process(payload);
        }
        res.writeHead(200, { 'Content-Type': 'image/gif' });
        res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')); // 1x1 transparent gif
      } catch (e) {
        console.error('[STANDALONE] /resolution-img error:', e.message);
        res.writeHead(500); res.end();
      }
      return;
    }

    // POST /api/fomo/identity-resolution — receives wallet from browser
    if (req.method === 'POST' && url.startsWith('/api/fomo/identity-resolution')) {
      let body = '';
      req.on('data', chunk => body += chunk.toString());
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body);
          console.log(`[STANDALONE] POST /resolution ← @${payload.handle} wallet=${payload.wallet?.substring(0,12)}...`);
          const result = await BrowserResolutionReceiver.process(payload);
          if (result.success) {
            console.log(`[STANDALONE] ✅ Resolved @${payload.handle}`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } else {
            console.log(`[STANDALONE] ❌ Rejected @${payload.handle}: ${result.reason}`);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, reason: result.reason }));
          }
        } catch (e) {
          console.error('[STANDALONE] /resolution parse error:', e.message);
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
        }
      });
      return;
    }

    // POST /api/fomo/identity-resolve — scraper resolves handle → address.
    // The address comes from FOMO's own authenticated API
    // (prod-api.fomo.family/v2/users/userHandle/{handle} → responseObject.address),
    // the same field the browser extension reads. Unlike the BrowserExtension
    // path above, this does NOT require the legacy FomoWatchlist state — the
    // scraper is an authenticated client reading FOMO's authoritative data, so
    // every crawled handle can be resolved directly.
    if (req.method === 'POST' && url.startsWith('/api/fomo/identity-resolve')) {
      let body = '';
      req.on('data', chunk => body += chunk.toString());
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body);
          const handle = String(payload.handle || '').trim().toLowerCase().replace(/^@+/, '');
          const address = String(payload.address || '').trim();

          if (!/^[a-zA-Z0-9_.-]{1,32}$/.test(handle)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, reason: 'INVALID_HANDLE_FORMAT' }));
            return;
          }
          if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, reason: 'INVALID_WALLET_FORMAT' }));
            return;
          }

          const FomoIdentity = require('./dist/models/FomoIdentity').default;

          // ── Modo conservador: barrido diario de identidades ──────────────
          // El índice mezcla DOS espacios de nombres en el campo `handle`:
          //   a) handles resueltos contra FOMO (verificationSource
          //      'fomoscan_extension'), y
          //   b) nombres para mostrar de Kolscan volcados por
          //      scripts/kolscan-leaderboard.js (source 'manual', sin
          //      verificationSource).
          // Un mismo nombre puede ser DOS personas distintas. Por eso el
          // barrido SÓLO añade y revalida: nunca desactiva una wallet activa ni
          // reasigna una wallet a otro handle. Reasignar vaciaba el scope del
          // monitor (el conjunto vigilado es la intersección de wallets entre
          // el índice y el leaderboard de Kolscan) sin dejar rastro.
          if (payload.source === 'IDENTITY_SWEEP') {
            // userId de FOMO: la ÚNICA línea base que distingue "la misma persona
            // cambió de wallet" de "el handle lo usa otra persona". Sin él, un
            // choque handle↔wallet es indistinguible de una colisión de nombres.
            const observedUserId = payload.fomoUserId ? String(payload.fomoUserId) : null;

            const takenByOther = await FomoIdentity.findOne({ handle, isActive: true, wallet: { $ne: address } });
            if (takenByOther) {
              // Scope vigilado (Kolscan): si la wallet ANTERIOR está dentro y la
              // rotación la desactiva, ese trader deja de vigilarse en silencio —
              // el daño exacto del incidente del 15-sep. Se lee sólo aquí, donde
              // hay choque de handle (raro). `null` = no se pudo leer → la política
              // no puede probar que sea inocuo y rechaza.
              const previousWalletInScope = (() => {
                try {
                  const scopePath = process.env.KOLSCAN_ACTIVE_WALLETS_PATH || path.join(__dirname, 'kolscan_active_wallets.json');
                  const parsed = JSON.parse(fs.readFileSync(scopePath, 'utf-8'));
                  const rows = Array.isArray(parsed) ? parsed : (parsed.wallets || []);
                  return rows.some((w) => w && w.wallet === takenByOther.wallet);
                } catch (e) { return null; }
              })();
              // Rotación permitida SÓLO cuando la política puede probar que es
              // inocua (procedencia FOMO, mismo usuario o sin base, wallet anterior
              // fuera del scope). Si no, se sigue rechazando — pero ahora el
              // rechazo viaja con el motivo y con las dos wallets, así que el
              // barrido puede registrar drift/recycling sin gastar otra llamada.
              const { decideWalletRotation, ROTATION_REASON_TEXT } = require('./dist/engines/fomo/IdentityRotationPolicy');
              const decision = decideWalletRotation({
                previousProvenance: takenByOther.verificationSource,
                previousUserId: takenByOther.fomoUserId,
                observedUserId,
                previousWalletInScope,
              });
              if (!decision.allow) {
                console.log(`[STANDALONE] ↷ identity-sweep @${handle}: handle ya activo con otra wallet (${takenByOther.wallet.substring(0, 8)}…) — no se toca [${decision.reason}]`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                  success: true,
                  skipped: 'HANDLE_TAKEN_BY_OTHER_WALLET',
                  handle,
                  wallet: takenByOther.wallet,
                  storedUserId: takenByOther.fomoUserId || null,
                  observedUserId,
                  refusedBecause: decision.reason,
                  reasonText: ROTATION_REASON_TEXT[decision.reason],
                }));
                return;
              }

              // setActiveWallet hace la rotación con historia: desactiva la
              // anterior y la deja en previousWallets (el motor de atribución
              // sigue mirando esas, ver SolanaTradeAttributionEngine).
              const rotated = await FomoIdentity.setActiveWallet(handle, address);
              const keepUserId = observedUserId || takenByOther.fomoUserId;
              await FomoIdentity.updateOne(
                { _id: rotated._id },
                {
                  $set: {
                    verificationSource: 'fomoscan_extension',
                    source: 'fomoscan',
                    ...(keepUserId ? { fomoUserId: keepUserId } : {}),
                    ...(payload.evidence?.observedAt ? { asOf: new Date(payload.evidence.observedAt) } : {}),
                    firstSeenAt: takenByOther.firstSeenAt || takenByOther.discoveredAt || new Date(),
                    discoveredAt: takenByOther.discoveredAt || takenByOther.firstSeenAt || new Date(),
                    lastUpdated: new Date(),
                  },
                }
              );
              console.log(`[STANDALONE] 🔁 identity-sweep @${handle}: wallet ROTADA ${takenByOther.wallet.substring(0, 8)}… → ${address.substring(0, 8)}… [${decision.reason}]`);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                success: true,
                action: 'rotated',
                handle,
                wallet: address,
                previousWallet: takenByOther.wallet,
                reason: decision.reason,
              }));
              return;
            }

            const samePair = await FomoIdentity.findOne({ handle, wallet: address });
            if (samePair) {
              samePair.isActive = true;
              samePair.verified = true;
              if (!samePair.verificationSource || samePair.verificationSource === 'unknown') samePair.verificationSource = 'fomoscan_extension';
              samePair.asOf = payload.evidence?.observedAt ? new Date(payload.evidence.observedAt) : new Date();
              samePair.lastVerifiedAt = new Date();
              samePair.lastUpdated = new Date();
              // Baseline del userId: es lo que permitirá reconocer la próxima vez
              // que sea la misma persona con otra wallet. Si el par ya era el mismo
              // y el userId cambió, es una contradicción de FOMO: se registra y se
              // adopta el observado (el par handle↔wallet sigue siendo el mismo).
              if (observedUserId && samePair.fomoUserId && samePair.fomoUserId !== observedUserId) {
                console.warn(`[STANDALONE] ⚠ identity-sweep @${handle}: mismo par handle↔wallet pero userId cambió (${samePair.fomoUserId} → ${observedUserId}) — se adopta el observado`);
              }
              if (observedUserId) samePair.fomoUserId = observedUserId;
              await samePair.save();
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, action: 'revalidated', handle, wallet: address }));
              return;
            }

            const walletOwner = await FomoIdentity.findOne({ wallet: address });
            if (walletOwner && walletOwner.handle !== handle) {
              console.log(`[STANDALONE] ↷ identity-sweep @${handle}: la wallet ${address.substring(0, 8)}… ya pertenece a @${walletOwner.handle} — no se renombra`);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, skipped: 'WALLET_BELONGS_TO_OTHER_HANDLE', handle, wallet: address, owner: walletOwner.handle }));
              return;
            }

            await FomoIdentity.create({
              handle,
              wallet: address,
              isActive: true,
              verified: true,
              verificationSource: 'fomoscan_extension',
              source: 'fomoscan',
              ...(observedUserId ? { fomoUserId: observedUserId } : {}),
              asOf: payload.evidence?.observedAt ? new Date(payload.evidence.observedAt) : new Date(),
              firstSeenAt: new Date(),
              discoveredAt: new Date(),
              lastVerifiedAt: new Date(),
              lastUpdated: new Date(),
              tiers: ['VERIFIED'],
              previousWallets: [],
              previousHandles: [],
            });
            console.log(`[STANDALONE] ✅ identity-sweep @${handle} → ${address.substring(0, 12)}… (alta${observedUserId ? `, userId ${observedUserId}` : ''})`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, action: 'created', handle, wallet: address }));
            return;
          }

          // 1. Deactivate any OTHER active wallet for this handle. Must run
          //    BEFORE the upsert below — the partial unique index on
          //    { handle } where isActive=true would otherwise reject it.
          const prevActive = await FomoIdentity.findOneAndUpdate(
            { handle, isActive: true, wallet: { $ne: address } },
            { $set: { isActive: false, deactivatedAt: new Date(), lastUpdated: new Date() } },
            { new: true }
          );

          // 2. Find or create the identity by wallet (wallet is uniquely indexed).
          // Finding by { handle, wallet } with upsert caused E11000 duplicate key error
          // when the wallet already existed under a previous handle.
          let identity = await FomoIdentity.findOne({ wallet: address });
          if (identity) {
            const prevHandle = identity.handle;
            identity.handle = handle;
            identity.isActive = true;
            identity.verified = true;
            identity.verificationSource = 'fomoscan_extension';
            identity.source = 'fomoscan';
            identity.asOf = payload.evidence?.observedAt ? new Date(payload.evidence.observedAt) : new Date();
            identity.lastVerifiedAt = new Date();
            identity.lastUpdated = new Date();
            if (prevHandle && prevHandle !== handle) {
              if (!Array.isArray(identity.previousHandles)) identity.previousHandles = [];
              if (!identity.previousHandles.includes(prevHandle)) identity.previousHandles.push(prevHandle);
            }
            if (prevActive && prevActive.wallet) {
              if (!Array.isArray(identity.previousWallets)) identity.previousWallets = [];
              if (!identity.previousWallets.includes(prevActive.wallet)) identity.previousWallets.push(prevActive.wallet);
            }
            await identity.save();
          } else {
            identity = await FomoIdentity.create({
              handle,
              wallet: address,
              isActive: true,
              verified: true,
              verificationSource: 'fomoscan_extension',
              source: 'fomoscan',
              asOf: payload.evidence?.observedAt ? new Date(payload.evidence.observedAt) : new Date(),
              firstSeenAt: new Date(),
              discoveredAt: new Date(),
              lastVerifiedAt: new Date(),
              lastUpdated: new Date(),
              tiers: ['VERIFIED'],
              previousWallets: prevActive?.wallet ? [prevActive.wallet] : [],
              previousHandles: [],
            });
          }

          console.log(`[STANDALONE] ✅ identity-resolve @${handle} → ${address.substring(0, 12)}...`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, handle, wallet: address }));
        } catch (e) {
          // Report the REAL failure (e.g. duplicate-key / DB errors) instead of
          // a misleading generic "Invalid JSON payload" — the scraper logs this.
          console.error('[STANDALONE] /identity-resolve error:', e?.message || e);
          res.writeHead(e && e.code === 11000 ? 409 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: e && e.message ? e.message : 'Unknown error' }));
        }
      });
      return;
    }

    // POST /api/fomo/trade-event — receives swaps payload
    if (req.method === 'POST' && url.startsWith('/api/fomo/trade-event')) {
      let body = '';
      req.on('data', chunk => body += chunk.toString());
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body);
          const { fomoHandle, data } = payload;
          const FomoTradeEvent = require('./dist/models/FomoTradeEvent').default;

          // G0.1: Reject events without a real identity handle. Never persist
          // 'unknown' / '@unknown' / null / empty / malformed handles.
          const isValidHandle = (h) =>
            typeof h === 'string' &&
            h.trim().length > 0 &&
            !/^@?unknown$/i.test(h.trim()) &&
            /^@?[a-zA-Z0-9_.-]{1,32}$/.test(h.trim());

          if (!isValidHandle(fomoHandle)) {
            console.warn(`[STANDALONE] /trade-event rejected: invalid fomoHandle=${JSON.stringify(fomoHandle)}`);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid fomoHandle' }));
            return;
          }
          
          const swaps = (data && data.responseObject && Array.isArray(data.responseObject.swaps))
            ? data.responseObject.swaps
            : [];

          if (swaps.length > 0) {
              // Single bulkWrite (1 round-trip) instead of N sequential
              // findOneAndUpdate upserts. The scraper forwards up to 100 swaps
              // per POST; N round-trips could exceed the 10s axios timeout and
              // drop swaps. ordered:false → one bad op doesn't block the rest.
              const seen = new Set();
              const ops = [];
              for (const swap of swaps) {
                  if (!swap || !swap.id || seen.has(swap.id)) continue;
                  seen.add(swap.id);
                  ops.push({
                      updateOne: {
                          filter: { fomoId: swap.id },
                          update: {
                              $set: {
                                  fomoId: swap.id,
                                  fomoHandle,
                                  displayWallet: swap.address,
                                  inTokenAddress: swap.inTokenAddress,
                                  inAmount: swap.inAmount,
                                  inHumanAmount: swap.inHumanAmount,
                                  outTokenAddress: swap.outTokenAddress,
                                  outAmount: swap.outAmount,
                                  outHumanAmount: swap.outHumanAmount,
                                  provider: swap.provider,
                                  createdAt: new Date(swap.createdAt),
                                  inNetworkId: swap.inNetworkId,
                                  outNetworkId: swap.outNetworkId,
                                  rawSwap: swap,
                              },
                              // ingestedAt = when OUR scraper first received it
                              // (monotonic-safe cursor for the feed signal loop;
                              // createdAt is fomo's own trade time and can arrive
                              // out of order → late events were skipped forever).
                              // detectedAt/latencyProbe are the latency MEASUREMENT
                              // (primer avistamiento en el poll + capa que lo
                              // agendó): $setOnInsert para que un re-envío del
                              // mismo swap no reescriba la primera detección.
                              $setOnInsert: {
                                  ingestedAt: new Date(),
                                  detectedAt: payload.detectedAt ? new Date(payload.detectedAt) : undefined,
                                  latencyProbe: (payload.tier || payload.rank || payload.pass) ? {
                                      tier: payload.tier || null,
                                      rank: payload.rank || null,
                                      pass: payload.pass || null,
                                  } : undefined,
                              },
                          },
                          upsert: true,
                      },
                  });
              }

              if (ops.length > 0) {
                  try {
                      await FomoTradeEvent.bulkWrite(ops, { ordered: false });
                  } catch (err) {
                      console.error(`[STANDALONE] bulkWrite error for @${fomoHandle}:`, err.message);
                  }
              }
              console.log(`[STANDALONE] 🎯 Ingested ${ops.length} trade events for @${fomoHandle}`);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));

          // Fire-and-forget: capture GeckoTerminal snapshots for the backtest.
          // Runs in the background (rate-limited) so it never delays the response.
          if (swaps.length > 0) {
              captureSnapshotsForSwaps(FomoTradeEvent, swaps)
                .catch((e) => console.error('[STANDALONE] snapshot capture failed:', e.message));
          }
        } catch (e) {
          console.error('[STANDALONE] /trade-event parse error:', e.message);
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
        }
      });
      return;
    }

    // POST /api/fomo/scraper-heartbeat — scraper health heartbeat. The
    // ScraperHealthCron reads this to detect a crashed/stuck scraper or an
    // expired Privy session.
    if (req.method === 'POST' && url.startsWith('/api/fomo/scraper-heartbeat')) {
      let body = '';
      req.on('data', chunk => body += chunk.toString());
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body);
          await mongoose.connection.db.collection('fomo_scraper_health').updateOne(
            { _id: 'scraper' },
            { $set: { ...payload, updatedAt: new Date() } },
            { upsert: true }
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
        } catch (e) {
          console.error('[STANDALONE] /scraper-heartbeat parse error:', e.message);
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
        }
      });
      return;
    }

    // POST /api/fomo/authorize-event — captures relay swap authorization
    // (/swaps/v2/authorize with relaySwapId + signatureChainId). Fires only when
    // a user EXECUTES a swap via the FOMO UI. Stored for forensic recovery of
    // the relay→on-chain executor link (the feed hides the tx signature).
    if (req.method === 'POST' && url.startsWith('/api/fomo/authorize-event')) {
      let body = '';
      req.on('data', chunk => body += chunk.toString());
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body);
          const doc = {
            ...payload,
            capturedAt: new Date(),
          };
          await mongoose.connection.db.collection('fomo_authorize_events').insertOne(doc);
          console.log(`[STANDALONE] 🔐 authorize-event captured: relaySwapId=${(payload.relaySwapId || '').slice(0, 24)} handle=@${payload.handle}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
        } catch (e) {
          console.error('[STANDALONE] /authorize-event parse error:', e.message);
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
        }
      });
      return;
    }

    // Health check
    if (req.method === 'GET' && url === '/health') {
      const unresolved = await FomoWatchlist.countDocuments({ identityStatus: 'unresolved' });
      const resolved = await FomoWatchlist.countDocuments({ identityStatus: 'resolved' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', unresolved, resolved }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  server.on('error', (e) => {
    console.error('[STANDALONE] Server error:', e.message);
    process.exit(1);
  });

  server.listen(3005, () => {
    console.log('═══════════════════════════════════════════════');
    console.log('  FOMO Resolution API — STANDALONE');
    console.log('  Listening on http://localhost:3005');
    console.log('═══════════════════════════════════════════════');
    console.log('  GET  /api/fomo/identity-resolution/next');
    console.log('  POST /api/fomo/identity-resolution');
    console.log('  GET  /health');
    console.log('═══════════════════════════════════════════════');
  });
}

main().catch(e => {
  console.error('[STANDALONE] Fatal:', e.message);
  process.exit(1);
});
