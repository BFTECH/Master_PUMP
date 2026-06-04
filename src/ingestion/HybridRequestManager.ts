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
  private redisConnection = QueueManager.getRedisConnection();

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
  public async handleCandidate(event: { mint: string; name?: string; symbol?: string; creator?: string; source: 'pumpportal' | 'pumpdev' }) {
    const mint = event.mint;

    // 1. In-process deduplication (fast path)
    if (CacheManager.tokenCandidateCache.has(mint)) {
      logger.debug(`[HYBRID_REQ_MANAGER] Candidate ${mint} already seen in memory. Skipping.`);
      return;
    }
    CacheManager.tokenCandidateCache.set(mint, true);

    // 2. Redis-backed authoritative deduplication
    try {
      const redisKey = `pulse:seen:${mint}`;
      const isNew = await this.redisConnection.set(redisKey, '1', 'EX', 300, 'NX'); // 5-min TTL
      if (!isNew) {
        logger.debug(`[HYBRID_REQ_MANAGER] Candidate ${mint} already seen in Redis. Skipping.`);
        return;
      }
    } catch (err: any) {
      logger.warn(`[HYBRID_REQ_MANAGER] Redis seen-check error: ${err.message}. Proceeding anyway.`);
    }

    logger.info(`[HYBRID_REQ_MANAGER] New candidate detected: ${event.symbol || 'UNKNOWN'} (${mint})`);

    // 3. IMMEDIATELY upsert token to MongoDB with WebSocket data.
    //    $setOnInsert ensures we never overwrite analysis data on subsequent events
    //    for the same token (e.g. duplicate WS messages from both providers).
    try {
      await Token.findOneAndUpdate(
        { mint },
        {
          $setOnInsert: {
            mint,
            name: event.name || `Token-${mint.slice(0, 6)}`,
            symbol: event.symbol || '???',
            creator: event.creator || 'unknown',
            source: event.source,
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
            firstSeenAt: new Date(),
            lastUpdatedAt: new Date(),
          }
        },
        { upsert: true, new: false }
      );
      MetricsCollector.incrementTokensAnalyzed();
      logger.info(`[HYBRID_REQ_MANAGER] Token ${event.symbol || mint} persisted to DB immediately.`);
    } catch (err: any) {
      logger.error(`[HYBRID_REQ_MANAGER] Failed to upsert token ${mint}:`, err.message);
      // Continue — heavy analysis may still enrich the record
    }

    // 4. Token Lock (prevent concurrent analysis for the same token)
    let lockPromise = this.tokenLocks.get(mint);
    if (lockPromise) {
      logger.debug(`[HYBRID_REQ_MANAGER] Analysis already running for ${mint}.`);
      return;
    }

    lockPromise = (async () => {
      try {
        await this.executeAnalysisWorkflow(mint);
      } finally {
        this.tokenLocks.delete(mint);
      }
    })();

    this.tokenLocks.set(mint, lockPromise);
    // Fire-and-forget: don't await so the ingestion loop isn't blocked
    lockPromise.catch(err => logger.error(`[HYBRID_REQ_MANAGER] Analysis error for ${mint}:`, err.message));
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
