import axios from 'axios';
import { logger } from '../shared/logger';
import { QueueManager } from '../queue/QueueManager';
import { EventNormalizer } from './EventNormalizer';
import { EventLakeCollector } from './EventLakeCollector';
import { HybridRequestManager } from './HybridRequestManager';

export class MeteoraPollingClient {
  private isRunning = false;
  private readonly intervalMs = 60000;

  public async start() {
    if (this.isRunning) return;
    this.isRunning = true;
    logger.info('[METEORA_POLLING] Starting Meteora DexScreener polling client (Sequential scheduler)');
    
    // Start sequential scheduler
    this.loop();
  }

  public stop() {
    this.isRunning = false;
    logger.info('[METEORA_POLLING] Stopping Meteora polling client');
  }

  private async loop() {
    while (this.isRunning) {
      const start = Date.now();
      
      try {
        await this.poll();
      } catch (err: any) {
        logger.error(`[METEORA_POLLING] Poll error: ${err.message}`);
      }

      const elapsed = Date.now() - start;
      const delay = Math.max(0, this.intervalMs - elapsed);
      
      await new Promise(r => setTimeout(r, delay));
    }
  }

  private async poll() {
    try {
      // Usamos el endpoint de latest token profiles de DexScreener
      const { data } = await axios.get('https://api.dexscreener.com/token-profiles/latest/v1', {
        timeout: 10000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'application/json'
        }
      });

      if (!data || !Array.isArray(data)) return;

      const newMints: string[] = [];
      const redis = QueueManager.getRedisConnection();

      // Filtrar y deduplicar rápidamente contra Redis
      for (const profile of data) {
        if (profile.chainId !== 'solana') continue;
        
        const mint = profile.tokenAddress;
        if (!mint) continue;

        const isKnown = await redis.get(`pulse:meteora:seen:${mint}`);
        if (!isKnown) {
          newMints.push(mint);
        }
      }

      if (newMints.length === 0) return;

      // Buscar pares para confirmar si es Meteora
      // DexScreener permite consultar hasta 30 tokens por comas
      const chunks = this.chunkArray(newMints, 30);
      let meteoraCount = 0;

      for (const chunk of chunks) {
        const url = `https://api.dexscreener.com/latest/dex/tokens/${chunk.join(',')}`;
        try {
          const res = await axios.get(url, {
            timeout: 10000,
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Accept': 'application/json'
            }
          });
          if (res.data && res.data.pairs) {
            const meteoraPairs = res.data.pairs.filter((p: any) => p.dexId === 'meteora' && p.chainId === 'solana');
            
            // Process discovered meteora pairs
            for (const pair of meteoraPairs) {
              const mint = pair.baseToken?.address;
              if (!mint) continue;

              // Check if we already processed this in this same batch
              const alreadyMarked = await redis.setnx(`pulse:meteora:seen:${mint}`, '1');
              if (alreadyMarked === 0) continue; // 0 means key existed

              // Set TTL for memory cleanup (e.g., 30 days)
              await redis.expire(`pulse:meteora:seen:${mint}`, 2592000);
              
              meteoraCount++;

              // Emit event manually through the pipeline
              this.handleNewMeteoraToken(pair);
            }
          }
        } catch (e: any) {
          logger.error(`[METEORA_POLLING] Error fetching pairs chunk: ${e.message}`);
        }
      }

      if (meteoraCount > 0) {
        logger.info(`[METEORA_POLLING] Discovered ${meteoraCount} new Meteora tokens in this cycle.`);
      }

    } catch (e: any) {
      logger.error(`[METEORA_POLLING] Error fetching latest profiles: ${e.message}`);
    }
  }

  private async handleNewMeteoraToken(pair: any) {
    const rawEvent = {
      mint: pair.baseToken.address,
      name: pair.baseToken.name,
      symbol: pair.baseToken.symbol,
      traderPublicKey: pair.pairAddress, // Using pair address as creator placeholder if unavailable
      fdv: pair.fdv,
      marketCap: pair.marketCap,
      txType: 'create'
    };

    const normalized = EventNormalizer.normalize(rawEvent, 'meteora');
    if (!normalized || normalized.type !== 'NEW_TOKEN') return;

    // Meteora tokens are inherently canonical
    normalized.canonical = true;

    // Pass directly to HybridRequestManager pipeline
    await EventLakeCollector.collect('NEW_TOKEN', normalized.mint, normalized);
    await HybridRequestManager.handleCandidate(normalized);
  }

  private chunkArray<T>(arr: T[], size: number): T[][] {
    const result = [];
    for (let i = 0; i < arr.length; i += size) {
      result.push(arr.slice(i, i + size));
    }
    return result;
  }
}
