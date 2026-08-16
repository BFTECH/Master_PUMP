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
  marketCapAtTrigger: number;
  signaled: boolean;
  messageId?: number; // to update Telegram messages
}

export class ConvergenceDetectorService {
  private buffer = new Map<string, ConvergenceBufferItem>();
  private persistTimers = new Map<string, NodeJS.Timeout>();
  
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

    const now = Date.now();
    let item = this.buffer.get(event.tokenMint);

    if (!item) {
      item = {
        mint: event.tokenMint,
        tokenSymbol: event.tokenSymbol,
        uniqueBuyers: new Map(),
        firstBuyAt: now,
        lastBuyAt: now,
        marketCapAtTrigger: event.marketCap || 0,
        signaled: false
      };
    } else if (now - item.firstBuyAt > this.CONVERGENCE_WINDOW_MS) {
      // Window expired, reset it (or we could just ignore, but resetting allows re-entry)
      item = {
        mint: event.tokenMint,
        tokenSymbol: event.tokenSymbol,
        uniqueBuyers: new Map(),
        firstBuyAt: now,
        lastBuyAt: now,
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
      item.lastBuyAt = now;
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
        
        await FomoConvergenceState.updateOne(
          { mint: item.mint },
          {
            $set: {
              tokenSymbol: item.tokenSymbol,
              firstBuyAt: new Date(item.firstBuyAt),
              lastBuyAt: new Date(item.lastBuyAt),
              uniqueBuyers: uniqueBuyersArray,
              marketCapAtTrigger: item.marketCapAtTrigger,
              signaled: item.signaled,
              messageId: item.messageId,
              expiresAt
            }
          },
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
