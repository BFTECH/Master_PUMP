import { logger } from '../../shared/logger';
import { FomoBuyEvent } from '../fomo/types';
import { signalSourceGate } from '../fomo/SignalSourceGate';
import { signalSourceModeService } from '../fomo/SignalSourceModeService';
import { fomoAlertService } from '../fomo/FomoAlertService';
import { fetchTokenInfo } from '../fomo/FomoMarketCap';
import { OnChainValidator } from '../validation/OnChainValidator';
import { CacheManager } from '../../shared/cache';
import { FomoConvergenceIntelligence } from '../fomo/FomoConvergenceIntelligence';
import { fomoCalibration } from '../fomo/FomoCalibration';
import { fomoFirstBuyFilter, FomoFirstBuyFilter } from '../fomo/FomoFirstBuyFilter';
import { FomoConvergenceState } from '../../models/FomoConvergenceState';

// Mock legacy interface to keep SignalEngine and OnChainValidator compiling
export interface OpportunitySnapshot {
  mint: string;
  smartWalletCount: number;
  eliteWalletCount: number;
  trustedWalletCount: number;
  convergenceWindowSeconds: number;
  averageQuality: number;
  maxQuality: number;
  combinedConfidence: number;
  weightedEvidence: number;
  marketCap: number;
  smartMoneyAttribution: any[];
  validationResult?: any;
}

export interface BuyerInfo {
  wallet: string;
  handle: string;
  tiers: string[];
  fomoRank?: number;
  timestamp: Date;
  solSpent: number;
  marketCap: number;
  qualityScore?: number;
  walletConfidence?: number;
  smartWalletReputation?: string;
  fomoVerified?: boolean;
  followers?: number;
  winRate?: number;
  roi7d?: number;
  roi30d?: number;
  dataQuality: 'PROFILED' | 'UNPROFILED';
}

export interface ConvergenceBufferItem {
  mint: string;
  tokenSymbol?: string;
  uniqueBuyers: Map<string, BuyerInfo>; // wallet -> BuyerInfo
  firstBuyAt: number;
  lastBuyAt: number;
  // Arrival time of the 2nd / 3rd INDEPENDENT buyer (velocity data for later).
  secondBuyerAt?: number;
  thirdBuyerAt?: number;
  marketCapAtTrigger: number;
  signaled: boolean;
  messageId?: number; // to update Telegram messages
}

export class ConvergenceDetectorService {
  private buffer = new Map<string, ConvergenceBufferItem>();
  private persistTimers = new Map<string, NodeJS.Timeout>();

  // FIRST_BUY_PER_TRADER_PER_TOKEN filter. Public so tests can inject an
  // in-memory store; production uses the default singleton (MongoDB-backed).
  public firstBuyFilter: FomoFirstBuyFilter = fomoFirstBuyFilter;
  
  // 5 minutes aggregation window
  private readonly CONVERGENCE_WINDOW_MS = 5 * 60 * 1000; 
  private cleanupTimer: NodeJS.Timeout | null = null;

  public async initialize() {
    if (!this.cleanupTimer) {
      // Restore state from MongoDB
      try {
        const now = new Date();
        const storedStates = await FomoConvergenceState.find({ expiresAt: { $gt: now } }).lean();
        let restoredCount = 0;
        for (const state of storedStates) {
          const uniqueBuyersMap = new Map<string, BuyerInfo>();
          (state.uniqueBuyers || []).forEach((b: any) => {
             uniqueBuyersMap.set(b.wallet, b as BuyerInfo);
          });
          
          this.buffer.set(state.mint, {
             mint: state.mint,
             tokenSymbol: state.tokenSymbol,
             firstBuyAt: state.firstBuyAt.getTime(),
             lastBuyAt: state.lastBuyAt.getTime(),
             secondBuyerAt: state.secondBuyerAt ? state.secondBuyerAt.getTime() : undefined,
             thirdBuyerAt: state.thirdBuyerAt ? state.thirdBuyerAt.getTime() : undefined,
             uniqueBuyers: uniqueBuyersMap,
             marketCapAtTrigger: state.marketCapAtTrigger,
             signaled: state.signaled,
             messageId: state.messageId
          });
          restoredCount++;
        }
        logger.info(`[CONVERGENCE] Restored ${restoredCount} active convergences from DB`);
      } catch (err: any) {
        logger.error(`[CONVERGENCE] Error restoring state from DB: ${err.message}`);
      }

      // Cleanup stale convergences every minute
      this.cleanupTimer = setInterval(() => this.cleanupBuffer(), 60 * 1000);

      // Low-frequency first-buy stats summary (§19 repeat-ratio metrics).
      this.firstBuyFilter.start();
    }
  }

  /**
   * Registers a FOMO buy event.
   */
  public async registerFomoBuy(event: FomoBuyEvent) {
    // 1. SIGNAL SOURCE GATE (Eligibility)
    const gateResult = await signalSourceGate.evaluate(event.wallet);
    if (!gateResult.accepted) {
      // Dropped (Not FOMO or invalid)
      return;
    }

    // 1.5 FIRST_BUY_PER_TRADER_PER_TOKEN — a trader's repeated BUY of the
    // same token must NOT re-enter convergence: it must not add a buyer, move
    // the score, renew the window, or churn alerts. Only the FIRST buy per
    // (canonicalHandle, tokenMint) passes through. Other traders entering the
    // same token still count (dedup is per trader+token, never global).
    const canonicalHandle = FomoFirstBuyFilter.canonicalHandle(
      gateResult.handle || event.handle || ''
    );
    const firstBuy = await this.firstBuyFilter.checkAndRecord(
      canonicalHandle,
      event.tokenMint,
      event.signature
    );
    if (!firstBuy.isFirst) {
      // Ignored: repeat BUY (or duplicate event) by the same trader on the same token.
      return;
    }

    const now = Date.now();
    // Real buy time (FOMO's `createdAt`, carried as event.timestamp). Guard
    // against clock skew / future-dated timestamps; fall back to `now` so the
    // window/TTL math never goes negative. This is what the alert shows as
    // "First Buy" — the actual trade time, NOT the processing time.
    const eventTs = event.timestamp ? event.timestamp.getTime() : now;
    const realBuyMs = (eventTs > 0 && eventTs <= now) ? eventTs : now;
    let item = this.buffer.get(event.tokenMint);

    if (!item) {
      item = {
        mint: event.tokenMint,
        tokenSymbol: event.tokenSymbol,
        uniqueBuyers: new Map(),
        firstBuyAt: realBuyMs,
        lastBuyAt: realBuyMs,
        marketCapAtTrigger: event.marketCap || 0,
        signaled: false
      };
    } else if (now - item.firstBuyAt > this.CONVERGENCE_WINDOW_MS) {
      // Window expired, reset it (or we could just ignore, but resetting allows re-entry)
      item = {
        mint: event.tokenMint,
        tokenSymbol: event.tokenSymbol,
        uniqueBuyers: new Map(),
        firstBuyAt: realBuyMs,
        lastBuyAt: realBuyMs,
        marketCapAtTrigger: event.marketCap || item.marketCapAtTrigger,
        signaled: false
      };
    }

    // Feed signals carry no symbol/marketCap (the swap feed has only addresses +
    // amounts). Enrich once per token so the alert shows $SYMBOL and a real MC
    // instead of "$??"/"N/A". No-op once enriched (guard short-circuits).
    if (!item.tokenSymbol || !item.marketCapAtTrigger) {
      try {
        const info = await fetchTokenInfo(item.mint);
        if (!item.tokenSymbol && info.symbol) item.tokenSymbol = info.symbol;
        if (!item.marketCapAtTrigger && info.marketCap > 0) item.marketCapAtTrigger = info.marketCap;
      } catch (e: any) {
        logger.debug(`[CONVERGENCE] token enrich failed for ${item.mint}: ${e.message}`);
      }
    }

    // Update buffer with this buyer
    if (!item.uniqueBuyers.has(event.wallet)) {
      item.uniqueBuyers.set(event.wallet, { 
        wallet: event.wallet,
        handle: event.handle || 'unknown',
        tiers: event.tiers || [],
        fomoRank: event.fomoRank,
        timestamp: event.timestamp || new Date(),
        solSpent: event.baseAmount || 0,
        marketCap: event.marketCap || 0,
        qualityScore: event.qualityScore,
        walletConfidence: event.walletConfidence,
        smartWalletReputation: event.smartWalletReputation,
        fomoVerified: event.fomoVerified,
        followers: event.followers,
        winRate: event.winRate,
        roi7d: event.roi7d,
        roi30d: event.roi30d,
        dataQuality: event.qualityScore !== undefined ? 'PROFILED' : 'UNPROFILED'
      });

      // Velocity bookkeeping (§12): record when the 2nd / 3rd INDEPENDENT
      // buyer arrived so timeToSecondBuyer / timeToThirdBuyer can be computed
      // later. Uses the buyer's own event timestamp (the real buy time).
      const buyerTs = (event.timestamp || new Date()).getTime();
      const buyerCount = item.uniqueBuyers.size;
      if (buyerCount === 2) item.secondBuyerAt = buyerTs;
      else if (buyerCount === 3) item.thirdBuyerAt = buyerTs;

      item.lastBuyAt = realBuyMs;
      item.marketCapAtTrigger = event.marketCap || item.marketCapAtTrigger;
      
      this.buffer.set(event.tokenMint, item);
      
      this.debouncedPersist(item);
      
      // Process it
      await this.processConvergence(item, event);
    }
  }

  private debouncedPersist(item: ConvergenceBufferItem) {
    const existingTimer = this.persistTimers.get(item.mint);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    
    const timer = setTimeout(async () => {
      this.persistTimers.delete(item.mint);
      try {
        const expiresAt = new Date(item.firstBuyAt + 30 * 60 * 1000); // 30 mins TTL
        const uniqueBuyersArray = Array.from(item.uniqueBuyers.values());

        const setDoc: any = {
          tokenSymbol: item.tokenSymbol,
          firstBuyAt: new Date(item.firstBuyAt),
          lastBuyAt: new Date(item.lastBuyAt),
          uniqueBuyers: uniqueBuyersArray,
          marketCapAtTrigger: item.marketCapAtTrigger,
          signaled: item.signaled,
          messageId: item.messageId,
          expiresAt
        };
        if (item.secondBuyerAt) setDoc.secondBuyerAt = new Date(item.secondBuyerAt);
        if (item.thirdBuyerAt) setDoc.thirdBuyerAt = new Date(item.thirdBuyerAt);

        await FomoConvergenceState.updateOne(
          { mint: item.mint },
          { $set: setDoc },
          { upsert: true }
        );
      } catch (err: any) {
        logger.error(`[CONVERGENCE] Error persisting state for ${item.mint}: ${err.message}`);
      }
    }, 1000); // 1 second debounce
    
    this.persistTimers.set(item.mint, timer);
  }

  private async processConvergence(item: ConvergenceBufferItem, latestEvent: FomoBuyEvent) {
    // 2. CRITICAL SAFETY GATE
    // Only check Critical Safety Gate once per token to avoid RPC spam
    if (!item.signaled && !CacheManager.analysisLockCache.has(`safety_${item.mint}`)) {
      const isSafe = await this.evaluateCriticalSafety(item.mint);
      if (!isSafe) {
        logger.info(`[CRITICAL_SAFETY_GATE] Dropped ${item.mint} (Malicious/Honeypot or High Risk)`);
        this.dropConvergence(item.mint); // Drop from convergence entirely
        return;
      }
      CacheManager.analysisLockCache.set(`safety_${item.mint}`, true);
    }

    // 3. PROBABILISTIC SCORING (Quality)
    const rawQualityScore = FomoConvergenceIntelligence.calculateConviction(item);
    
    // 3.5 HISTORICAL CALIBRATION
    const calibratedProb = fomoCalibration.calibrate(rawQualityScore);
    const displayScore = rawQualityScore; // Can use calibratedProb later in UI
    
    // 4. SIGNAL CLASSIFIER
    const topTraders = await signalSourceModeService.getTopTraders();
    const buyers = Array.from(item.uniqueBuyers.values());
    
    const hasTopTrader = buyers.some(b => 
      topTraders.some(tt => tt.toLowerCase() === b.handle.toLowerCase())
    );

    const signalType = hasTopTrader ? 'FOMO_TOP_TRADER' : 'FOMO_TOKEN';

    logger.info(`[CONVERGENCE] Evaluated ${item.mint}: ${buyers.length} buyers -> ${signalType}`);

    // Send or Update Telegram Alert
    try {
      const messageId = await fomoAlertService.sendOrUpdateCanonicalAlert(item, signalType, latestEvent, {
        rawScore: rawQualityScore,
        calibratedProb: calibratedProb
      });
      if (messageId && !item.messageId) {
        item.messageId = messageId;
        item.signaled = true;
        this.debouncedPersist(item);
      }
    } catch (err: any) {
      logger.error(`[CONVERGENCE] Error sending alert for ${item.mint}: ${err.message}`);
    }
  }

  private async evaluateCriticalSafety(mint: string): Promise<boolean> {
    try {
      // Mocking a snapshot to satisfy OnChainValidator interface
      const mockSnapshot: any = { mint };
      await OnChainValidator.validateConvergence(mockSnapshot);
      // If validateConvergence doesn't throw or return early, it sets validationResult
      // But actually validateConvergence rejects by returning early.
      // A better way is to just call the internal checks, but we'll use a simplified check here.
      
      const bundledSupply = await (OnChainValidator as any).checkBundledSupply(mint);
      const deployerRisk = await (OnChainValidator as any).checkDeployerRisk(mint, 'helius');
      
      if (deployerRisk === 'HIGH' || (bundledSupply?.value !== undefined && bundledSupply.value > 80)) {
         return false; // Critical risk
      }
      return true;
    } catch (e) {
      // If validation fails (e.g. RPC timeout), we default to true to not drop legitimate FOMO
      return true; 
    }
  }



  private dropConvergence(mint: string) {
    this.buffer.delete(mint);
    const existingTimer = this.persistTimers.get(mint);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.persistTimers.delete(mint);
    }
    // Delete from durable state (fire and forget)
    FomoConvergenceState.deleteOne({ mint }).catch(err => 
      logger.error(`[CONVERGENCE] Error deleting state for ${mint}: ${err.message}`)
    );
  }

  private cleanupBuffer() {
    const now = Date.now();
    for (const [mint, item] of this.buffer.entries()) {
      // Keep in buffer for up to 30 mins to allow late updates or to avoid quick resets
      if (now - item.firstBuyAt > 30 * 60 * 1000) {
        this.dropConvergence(mint);
      }
    }
  }
}

export const ConvergenceDetector = new ConvergenceDetectorService();
