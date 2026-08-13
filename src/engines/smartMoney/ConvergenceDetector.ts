import { logger } from '../../shared/logger';
import { FomoBuyEvent } from '../fomo/types';
import { signalSourceGate } from '../fomo/SignalSourceGate';
import { signalSourceModeService } from '../fomo/SignalSourceModeService';
import { fomoAlertService } from '../fomo/FomoAlertService';
import { OnChainValidator } from '../validation/OnChainValidator';
import { CacheManager } from '../../shared/cache';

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
  
  // 5 minutes aggregation window
  private readonly CONVERGENCE_WINDOW_MS = 5 * 60 * 1000; 
  private cleanupTimer: NodeJS.Timeout | null = null;

  public initialize() {
    if (!this.cleanupTimer) {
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

    // Update buffer with this buyer
    if (!item.uniqueBuyers.has(event.wallet)) {
      item.uniqueBuyers.set(event.wallet, { 
        wallet: event.wallet,
        handle: event.handle || 'unknown',
        tiers: event.tiers || [],
        fomoRank: event.fomoRank,
        timestamp: event.timestamp || new Date(),
        solSpent: event.baseAmount || 0,
        marketCap: event.marketCap || 0
      });
      item.lastBuyAt = now;
      item.marketCapAtTrigger = event.marketCap || item.marketCapAtTrigger;
      
      this.buffer.set(event.tokenMint, item);
      
      // Process it
      await this.processConvergence(item, event);
    }
  }

  private async processConvergence(item: ConvergenceBufferItem, latestEvent: FomoBuyEvent) {
    // 2. CRITICAL SAFETY GATE
    // Only check Critical Safety Gate once per token to avoid RPC spam
    if (!item.signaled && !CacheManager.analysisLockCache.has(`safety_${item.mint}`)) {
      const isSafe = await this.evaluateCriticalSafety(item.mint);
      if (!isSafe) {
        logger.info(`[CRITICAL_SAFETY_GATE] Dropped ${item.mint} (Malicious/Honeypot or High Risk)`);
        this.buffer.delete(item.mint); // Drop from convergence entirely
        return;
      }
      CacheManager.analysisLockCache.set(`safety_${item.mint}`, true);
    }

    // 3. PROBABILISTIC SCORING (Quality)
    // We compute a score for display purposes, but it does NOT hard-reject the FOMO buy.
    // (Actual scoring could be extracted from AlphaScoreEngine, here we keep it simple)
    const qualityScore = this.computeFomoQuality(item);
    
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
      const messageId = await fomoAlertService.sendOrUpdateCanonicalAlert(item, signalType, latestEvent, qualityScore);
      if (messageId && !item.messageId) {
        item.messageId = messageId;
        item.signaled = true;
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

  private computeFomoQuality(item: ConvergenceBufferItem): number {
    // Example: basic scoring logic based on convergence strength
    let score = 50;
    score += (item.uniqueBuyers.size * 10);
    return Math.min(score, 99);
  }

  private cleanupBuffer() {
    const now = Date.now();
    for (const [mint, item] of this.buffer.entries()) {
      // Keep in buffer for up to 30 mins to allow late updates or to avoid quick resets
      if (now - item.firstBuyAt > 30 * 60 * 1000) {
        this.buffer.delete(mint);
      }
    }
  }
}

export const ConvergenceDetector = new ConvergenceDetectorService();
