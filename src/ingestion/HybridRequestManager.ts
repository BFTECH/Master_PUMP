import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { CacheManager } from '../shared/cache';
import { 
  TOKEN_ANALYSIS_COOLDOWN_MS, 
  MAX_CONCURRENT_HEAVY_ANALYSIS,
} from '../shared/config';
import { QueueManager } from '../queue/QueueManager';
import { RiskEngine } from '../engines/risk/RiskEngine';
import Token from '../models/Token';
import { SupplyResolver } from '../providers/SupplyResolver';

class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private max: number) {}

  public async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    return new Promise((resolve) => {
      this.queue.push(resolve);
    });
  }

  public release() {
    this.active--;
    if (this.queue.length > 0) {
      this.active++;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

class HybridRequestManagerService {
  private tokenLocks = new Map<string, Promise<void>>();
  private semaphore = new Semaphore(MAX_CONCURRENT_HEAVY_ANALYSIS);
  private _redisConnection: ReturnType<typeof QueueManager.getRedisConnection> | null = null;

  private get redisConnection() {
    if (!this._redisConnection) {
      this._redisConnection = QueueManager.getRedisConnection();
    }
    return this._redisConnection;
  }

  /**
   * Processes a newly detected token candidate.
   *
   * New strategy (fixes empty listings):
   * 1. In-memory + Redis deduplication — skip tokens already queued.
   * 2. IMMEDIATELY upsert the token to MongoDB with the WebSocket event data
   *    so the bot menus always have tokens to display — no waiting for analysis.
   * 3. Asynchronously run the heavy analysis pipeline (RiskEngine + AlphaScoring)
   *    to enrich the token record over time.
   *
   * The old pre-filter (trade-reconstruction before saving) was the root cause of
   * empty listings: brand-new tokens have 0 indexed transactions and were silently
   * discarded before ever reaching the database.
   */
  public async handleCandidate(event: { mint: string; name?: string; symbol?: string; creator?: string; source: 'pumpportal' | 'pumpdev' | 'meteora' | 'raydium' | 'orca'; canonical: boolean; raw?: any }) {
    const mint = event.mint;
    const now = new Date();

    try {
      let token = await Token.findOne({ mint });
      let isNew = false;
      if (!token) {
        isNew = true;
        token = new Token({
          mint,
          name: event.name || `Token-${mint.slice(0, 6)}`,
          symbol: event.symbol || '???',
          creator: event.creator || 'unknown',
          status: 'candidate',
          screeningCycles: 0,
          alphaScore: 0,
          riskScore: 0,
          buyVelocity: 0,
          momentum: 0,
          marketcap: 0,
          liquidity: 0,
          holders: 0,
          metrics: [],
          firstSeenAt: now,
          lastUpdatedAt: now,
          source: event.source,
          isCanonical: event.canonical
        });
      }

      if (event.source === 'pumpportal') {
        if (!token.firstSeenPumpPortal) {
          token.firstSeenPumpPortal = now;
          token.isCanonical = true;
          token.source = 'pumpportal'; // Authoritative source
          if (token.firstSeenPumpDev) {
            token.latencyDeltaMs = now.getTime() - token.firstSeenPumpDev.getTime();
            logger.info(`[HYBRID_REQ_MANAGER] Latency Oracle: PumpPortal saw ${token.symbol || mint} (${(token.latencyDeltaMs).toFixed(0)}ms after PumpDev).`);
          }
        }
      } else if (event.source === 'pumpdev') {
        if (!token.firstSeenPumpDev) {
          token.firstSeenPumpDev = now;
          if (token.firstSeenPumpPortal) {
            token.latencyDeltaMs = token.firstSeenPumpPortal.getTime() - now.getTime(); // negative means PumpDev saw it after PumpPortal
            logger.info(`[HYBRID_REQ_MANAGER] Latency Oracle: PumpDev saw ${token.symbol || mint} (${Math.abs(token.latencyDeltaMs).toFixed(0)}ms after PumpPortal).`);
          }
        }
      }

      await token.save();

      if (isNew) {
        // Enriquecer supply antes de encolar evaluación (resolución única)
        try {
          const supply = await SupplyResolver.resolveSupply(mint);
          token.totalSupply = supply;
          if (event.raw && event.raw.fdv) {
            token.fdv = event.raw.fdv;
          }
          await token.save();
        } catch (e: any) {
          logger.error(`[HYBRID_REQ_MANAGER] Failed to enrich supply for ${mint}: ${e.message}`);
        }

        MetricsCollector.incrementTokensAnalyzed();
        logger.info(`[HYBRID_REQ_MANAGER] Token ${event.symbol || mint} persisted to DB immediately (Supply: ${token.totalSupply}).`);
      }

      // 2. Only run the analysis workflow if the token has been marked canonical (seen by PumpPortal)
      if (!token.isCanonical) {
        logger.debug(`[HYBRID_REQ_MANAGER] Token ${mint} is not yet canonical (only seen by PumpDev). Skipping heavy analysis.`);
        return;
      }

      // 3. Token Lock (prevent concurrent analysis for the same token cross-process & in-memory)
      if (this.tokenLocks.has(mint)) {
        logger.debug(`[HYBRID_REQ_MANAGER] Analysis already running for ${mint} (local memory).`);
        return;
      }

      // Redis cross-process lock (NX)
      try {
        const lockKey = `pulse:lock:analysis:${mint}`;
        const acquired = await this.redisConnection.set(lockKey, '1', 'PX', 30000, 'NX');
        if (!acquired) {
          logger.debug(`[HYBRID_REQ_MANAGER] Analysis already locked for ${mint} (Redis cross-process).`);
          return;
        }
      } catch (err: any) {
        logger.warn(`[HYBRID_REQ_MANAGER] Redis lock error for ${mint}: ${err.message}`);
      }

      const lockPromise = (async () => {
        try {
          await this.executeAnalysisWorkflow(mint);
        } finally {
          this.tokenLocks.delete(mint);
          try {
            await this.redisConnection.del(`pulse:lock:analysis:${mint}`);
          } catch (e: any) {}
        }
      })();

      this.tokenLocks.set(mint, lockPromise);
      // Fire-and-forget: don't await so the ingestion loop isn't blocked
      lockPromise.catch((err: any) => logger.error(`[HYBRID_REQ_MANAGER] Analysis error for ${mint}:`, err.message));
    } catch (err: any) {
      logger.error(`[HYBRID_REQ_MANAGER] Failed to handle candidate ${mint}:`, err.message);
    }
  }

  /**
   * Executes the heavy analysis workflow with cooldown checks, jitter, and concurrency limits.
   * Runs AFTER the token is already saved to MongoDB.
   */
  private async executeAnalysisWorkflow(mint: string) {
    // 1. Check Cooldowns (avoid re-analyzing the same token within TOKEN_ANALYSIS_COOLDOWN_MS)
    if (CacheManager.analysisLockCache.has(mint)) {
      logger.debug(`[HYBRID_REQ_MANAGER] Cooldown active for ${mint} (memory). Skipping analysis.`);
      return;
    }

    try {
      const cooldownKey = `pulse:cooldown:${mint}`;
      const onCooldown = await this.redisConnection.get(cooldownKey);
      if (onCooldown) {
        logger.debug(`[HYBRID_REQ_MANAGER] Cooldown active for ${mint} (Redis). Skipping analysis.`);
        return;
      }
      // Set cooldown early to prevent duplicate analysis across instances
      await this.redisConnection.set(cooldownKey, '1', 'PX', TOKEN_ANALYSIS_COOLDOWN_MS);
    } catch (err: any) {
      logger.warn(`[HYBRID_REQ_MANAGER] Redis cooldown-check error: ${err.message}`);
    }

    CacheManager.analysisLockCache.set(mint, true);

    // 2. Jitter delay (±5s) to spread RPC load and avoid rate-limit bursts
    const jitterDelay = Math.random() * 5000;
    logger.debug(`[HYBRID_REQ_MANAGER] Analysis for ${mint} delayed ${(jitterDelay / 1000).toFixed(2)}s (jitter)`);
    await new Promise((resolve) => setTimeout(resolve, jitterDelay));

    // 3. Acquire global concurrency semaphore
    await this.semaphore.acquire();
    logger.debug(`[HYBRID_REQ_MANAGER] Semaphore acquired for ${mint}. Running RiskEngine.`);

    try {
      // 4. RiskEngine internally runs TradeReconstructionEngine and enqueues AlphaScoring
      const riskEngine = new RiskEngine();
      await riskEngine.analyzeToken(mint);
    } catch (err: any) {
      logger.error(`[HYBRID_REQ_MANAGER] Heavy analysis failed for ${mint}:`, err.message);
    } finally {
      this.semaphore.release();
      logger.debug(`[HYBRID_REQ_MANAGER] Semaphore released for ${mint}.`);
    }
  }
}

export const HybridRequestManager = new HybridRequestManagerService();
