import http from 'http';
import { logger } from '../../shared/logger';
import FomoWatchlist from '../../models/FomoWatchlist';
import FomoRawEvent from '../../models/FomoRawEvent';
import FomoTradeEvent from '../../models/FomoTradeEvent';
import { BrowserResolutionReceiver } from './BrowserResolutionReceiver';

export class FomoBrowserApiService {
  private server: http.Server | null = null;
  private port = 3005;

  public start() {
    this.server = http.createServer(async (req, res) => {
      // Basic CORS headers
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = req.url || '';

      if (req.method === 'GET' && url.startsWith('/api/fomo/identity-resolution/next')) {
        await this.handleNext(req, res);
      } else if (req.method === 'POST' && url.startsWith('/api/fomo/identity-resolution')) {
        await this.handleResolution(req, res);
      } else if (req.method === 'POST' && url.startsWith('/api/fomo/raw-event')) {
        await this.handleRawEvent(req, res);
      } else if (req.method === 'POST' && url.startsWith('/api/fomo/trade-event')) {
        await this.handleTradeEvent(req, res);
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
      }
    });

    this.server.listen(this.port, () => {
      logger.info(`[FOMO_BROWSER_API] Server listening on port ${this.port}`);
    });
  }

  public stop() {
    if (this.server) {
      this.server.close(() => {
        logger.info('[FOMO_BROWSER_API] Server shut down');
      });
    }
  }

  private async handleNext(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      // Find one unresolved handle
      const entry = await FomoWatchlist.findOne({ identityStatus: 'unresolved' }).sort({ createdAt: 1 });
      
      if (!entry) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ handle: null, message: 'All handles resolved' }));
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        handle: entry.handle,
        profileUrl: `https://fomo.family/profile/${entry.handle}`
      }));
    } catch (err: any) {
      logger.error(`[FOMO_BROWSER_API] /next Error: ${err.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    }
  }

  private async handleResolution(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
    });

    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const result = await BrowserResolutionReceiver.process(payload);

        if (result.success) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, reason: result.reason }));
        }
      } catch (err: any) {
        logger.error(`[FOMO_BROWSER_API] /resolution Error: ${err.message}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
      }
    });
  }

  private async handleRawEvent(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });

    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        
        await FomoRawEvent.create({
          endpoint: payload.endpoint || 'unknown',
          method: payload.method || 'unknown',
          payload: payload.data,
          headers: payload.headers
        });

        logger.info(`[FOMO_BROWSER_API] Raw event captured from ${payload.endpoint}`);
        res.writeHead(200);
        res.end(JSON.stringify({ status: 'ok' }));
      } catch (err) {
        logger.error(`Error processing fomo raw event: ${err}`);
        res.writeHead(500);
        res.end();
      }
    });
    return;
  }

  private async handleTradeEvent(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', async () => {
        try {
            const payload = JSON.parse(body);
            const { fomoHandle, data } = payload;
            
            if (data && data.responseObject && Array.isArray(data.responseObject.swaps)) {
                for (const swap of data.responseObject.swaps) {
                    try {
                        // Upsert to avoid duplicates using fomoId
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
                        logger.error(`Error saving trade event ${swap.id}: ${err}`);
                    }
                }
                logger.info(`[FomoBrowserApi] Ingested ${data.responseObject.swaps.length} trade events for ${fomoHandle}`);
            }

            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ status: 'ok' }));
        } catch (err) {
            logger.error(`Error processing fomo trade event: ${err}`);
            res.writeHead(500);
            res.end();
        }
    });
  }
}

export const FomoBrowserApi = new FomoBrowserApiService();
