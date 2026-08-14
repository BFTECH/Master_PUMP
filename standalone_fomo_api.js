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
          
          if (data && data.responseObject && Array.isArray(data.responseObject.swaps)) {
              for (const swap of data.responseObject.swaps) {
                  try {
                      await FomoTradeEvent.findOneAndUpdate(
                          { fomoId: swap.id },
                          {
                              fomoId: swap.id,
                              fomoHandle: fomoHandle,
                              displayWallet: swap.address,
                              inTokenAddress: swap.inTokenAddress,
                              inAmount: swap.inAmount,
                              inHumanAmount: swap.inHumanAmount,
                              outTokenAddress: swap.outTokenAddress,
                              outAmount: swap.outAmount,
                              outHumanAmount: swap.outHumanAmount,
                              provider: swap.provider,
                              createdAt: new Date(swap.createdAt),
                          },
                          { upsert: true, new: true }
                      );
                  } catch (err) {
                      console.error(`Error saving trade event ${swap.id}:`, err);
                  }
              }
              console.log(`[STANDALONE] 🎯 Ingested ${data.responseObject.swaps.length} trade events for @${fomoHandle}`);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
        } catch (e) {
          console.error('[STANDALONE] /trade-event parse error:', e.message);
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
