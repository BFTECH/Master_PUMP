import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { CacheManager } from '../shared/cache';
import { 
  TOKEN_ANALYSIS_COOLDOWN_MS, 
  MAX_CONCURRENT_HEAVY_ANALYSIS,
  CANDIDATE_MIN_BUY_COUNT,
  CANDIDATE_MIN_HOLDERS,
  CANDIDATE_MIN_MARKETCAP
} from '../shared/config';
import { QueueManager } from '../queue/QueueManager';
import { TradeReconstructionEngine } from '../engines/tradeReconstruction/TradeReconstructionEngine';
import { RiskEngine } from '../engines/risk/RiskEngine';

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
   * Runs candidate filtering, deduplication, locks, cooldowns, and schedules heavy analysis.
   */
  public async handleCandidate(event: { mint: string; name?: string; symbol?: string; creator?: string; source: 'pumpportal' | 'pumpdev' }) {
    const mint = event.mint;

    // 1. In-process deduplication check
    if (CacheManager.tokenCandidateCache.has(mint)) {
      logger.debug(`[HYBRID_REQ_MANAGER] Candidate ${mint} already seen recently in memory. Skipping.`);
      return;
    }
    CacheManager.tokenCandidateCache.set(mint, true);

    // 2. Redis-backed authoritative deduplication
    try {
      const redisKey = `pulse:seen:${mint}`;
      const isNew = await this.redisConnection.set(redisKey, '1', 'EX', 300, 'NX'); // 5 minutes TTL
      if (!isNew) {
        logger.debug(`[HYBRID_REQ_MANAGER] Candidate ${mint} already seen in Redis. Skipping.`);
        return;
      }
    } catch (err: any) {
      logger.warn(`[HYBRID_REQ_MANAGER] Redis seen-check error: ${err.message}. Proceeding anyway.`);
    }

    logger.info(`[HYBRID_REQ_MANAGER] New candidate token detected: ${event.symbol || 'UNKNOWN'} (${mint})`);

    // 3. Quick trade reconstruction for Candidate Filtering
    let trades: any[] = [];
    try {
      // Do a lightweight trade reconstruction (last 15 txs) to evaluate candidate eligibility
      trades = await TradeReconstructionEngine.reconstructTrades(mint, 15);
    } catch (err: any) {
      logger.error(`[HYBRID_REQ_MANAGER] Pre-reconstruction failed for ${mint}:`, err.message);
    }

    const buysCount = trades.filter(t => t.side === 'buy').length;
    const uniqueHolders = new Set(trades.map(t => t.wallet)).size;

    // Estimate marketcap
    let estimatedMc = 0;
    if (trades.length > 0) {
      const latest = trades[trades.length - 1];
      const priceInSol = latest.amountSol / latest.amountToken;
      estimatedMc = Math.round(priceInSol * 1_000_000_000 * 150);
    }

    // Apply CandidateFilter thresholds
    if (buysCount < CANDIDATE_MIN_BUY_COUNT) {
      logger.info(`[HYBRID_REQ_MANAGER] Candidate ${mint} discarded. Buys: ${buysCount} < Min: ${CANDIDATE_MIN_BUY_COUNT}`);
      MetricsCollector.incrementError('DISCARDED_FILTER_BUYS');
      return;
    }

    if (uniqueHolders < CANDIDATE_MIN_HOLDERS) {
      logger.info(`[HYBRID_REQ_MANAGER] Candidate ${mint} discarded. Holders: ${uniqueHolders} < Min: ${CANDIDATE_MIN_HOLDERS}`);
      MetricsCollector.incrementError('DISCARDED_FILTER_HOLDERS');
      return;
    }

    if (estimatedMc < CANDIDATE_MIN_MARKETCAP) {
      logger.info(`[HYBRID_REQ_MANAGER] Candidate ${mint} discarded. MC: $${estimatedMc} < Min: $${CANDIDATE_MIN_MARKETCAP}`);
      MetricsCollector.incrementError('DISCARDED_FILTER_MC');
      return;
    }

    // 4. Token Lock (Avoid concurrent analysis for the same token)
    let lockPromise = this.tokenLocks.get(mint);
    if (lockPromise) {
      logger.debug(`[HYBRID_REQ_MANAGER] Analysis already running for ${mint}. Waiting for it...`);
      return lockPromise;
    }

    lockPromise = (async () => {
      try {
        await this.executeAnalysisWorkflow(mint);
      } finally {
        this.tokenLocks.delete(mint);
      }
    })();

    this.tokenLocks.set(mint, lockPromise);
    await lockPromise;
  }

  /**
   * Executes the analysis workflow with cooldown checks, scheduler jitter, and concurrency limits.
   */
  private async executeAnalysisWorkflow(mint: string) {
    // 1. Check Cooldowns (Avoid re-analyzing same token within 60s)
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
      
      // Set cooldown lock early to prevent other instances from picking it up
      await this.redisConnection.set(cooldownKey, '1', 'PX', TOKEN_ANALYSIS_COOLDOWN_MS);
    } catch (err: any) {
      logger.warn(`[HYBRID_REQ_MANAGER] Redis cooldown-check error: ${err.message}`);
    }

    CacheManager.analysisLockCache.set(mint, true);

    // 2. Request Scheduler (Jitter delay of ±5 seconds to prevent rate-limit bursts)
    const jitterDelay = Math.random() * 5000;
    logger.debug(`[HYBRID_REQ_MANAGER] Scheduling analysis for ${mint} with jitter delay of ${(jitterDelay / 1000).toFixed(2)}s`);
    await new Promise((resolve) => setTimeout(resolve, jitterDelay));

    // 3. Acquire Concurrency Semaphore
    logger.debug(`[HYBRID_REQ_MANAGER] Acquiring concurrency slot for ${mint}...`);
    await this.semaphore.acquire();
    logger.debug(`[HYBRID_REQ_MANAGER] Concurrency slot acquired for ${mint}. Running analysis.`);

    try {
      // 4. Run Risk and Alpha Scoring Engine (runs Trade Reconstruction internally)
      const riskEngine = new RiskEngine();
      await riskEngine.analyzeToken(mint);
    } catch (err: any) {
      logger.error(`[HYBRID_REQ_MANAGER] Failed heavy analysis for ${mint}:`, err.message);
    } finally {
      // 5. Release Concurrency Semaphore
      this.semaphore.release();
      logger.debug(`[HYBRID_REQ_MANAGER] Concurrency slot released for ${mint}.`);
    }
  }
}

export const HybridRequestManager = new HybridRequestManagerService();
