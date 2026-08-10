import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import SmartWallet from '../../models/SmartWallet';
import WalletProfile from '../../models/WalletProfile';
import { OnChainValidator } from '../validation/OnChainValidator';
import { CacheManager } from '../../shared/cache';
import { WalletIntelligence } from './WalletIntelligence';
import { FomoDiscoveryProvider } from '../fomo/FomoDiscoveryProvider';

export interface OpportunitySnapshot {
  mint: string;
  timestamp: Date;
  tokenAge: number; // in seconds
  marketCap: number;
  liquidity: number; // estimated if available
  
  smartWalletCount: number;
  eliteWalletCount: number;
  trustedWalletCount: number;
  
  // Wallet Intelligence Metrics
  averageQuality: number;
  maxQuality: number;
  combinedConfidence: number;
  weightedEvidence: number;
  
  firstSmartWalletAt: Date;
  lastSmartWalletAt: Date;
  convergenceWindowSeconds: number;
  
  smartMoneyAttribution: Array<{
    wallet: string;
    discoverySource: 'FOMO' | 'ONCHAIN' | 'BOTH';
    firstDiscoveredBy: 'FOMO' | 'ONCHAIN';
    fomoHandle?: string;
  }>;
  
  validationResult?: any;
  signalDecision?: any;
}

interface BuyerInfo {
  reputation: string;
  timestamp: number;
  qualityScore: number;
  confidence: number;
  recencyWeight: number;
  discoverySource: 'FOMO' | 'ONCHAIN' | 'BOTH';
  firstDiscoveredBy: 'FOMO' | 'ONCHAIN';
  fomoHandle?: string;
}

interface ConvergenceBufferItem {
  mint: string;
  uniqueBuyers: Map<string, BuyerInfo>; // wallet -> BuyerInfo
  firstSmartWalletAt: number;
  lastSmartWalletAt: number;
  marketCapAtTrigger: number;
  signaled: boolean;
}

export class ConvergenceDetectorService {
  private buffer = new Map<string, ConvergenceBufferItem>();
  
  // env configurables
  private readonly MIN_SMART_WALLETS = config.minSmartWallets;
  private readonly MIN_ELITE_WALLETS = config.minEliteWallets;
  private readonly MIN_TRUSTED_WALLETS = config.minTrustedWallets;
  private readonly CONVERGENCE_WINDOW_MS = config.convergenceWindowSeconds * 1000;
  private readonly MAX_BUFFER_SIZE = 5000;
  private cleanupTimer: NodeJS.Timeout | null = null;

  public initialize() {
    if (!this.cleanupTimer) {
      // Cleanup stale convergences every 30 seconds
      this.cleanupTimer = setInterval(() => this.cleanupBuffer(), 30 * 1000);
    }
  }

  /**
   * Registers a buy event from a verified SmartWallet.
   * Handles deduplication (wallet is unique in the Map).
   */
  public async registerSmartMoneyBuy(mint: string, walletAddress: string, marketCap: number) {
    // Basic deduplication for signals already emitted
    if (CacheManager.analysisLockCache.has(mint)) return;

    const now = Date.now();
    
    // Enforce buffer limit
    if (this.buffer.size >= this.MAX_BUFFER_SIZE && !this.buffer.has(mint)) {
      this.enforceBufferLimit();
    }

    let item = this.buffer.get(mint);

    if (!item) {
      item = {
        mint,
        uniqueBuyers: new Map(),
        firstSmartWalletAt: now,
        lastSmartWalletAt: now,
        marketCapAtTrigger: marketCap,
        signaled: false
      };
    }

    // Ignore if window expired since the first buy
    if (now - item.firstSmartWalletAt > this.CONVERGENCE_WINDOW_MS) {
      // Window expired, reset it
      item = {
        mint,
        uniqueBuyers: new Map(),
        firstSmartWalletAt: now,
        lastSmartWalletAt: now,
        marketCapAtTrigger: marketCap,
        signaled: false
      };
    }

    // P0 FIX: Determine reputation and intelligence metrics from the real production WalletProfile
    const profile = await WalletProfile.findOne({ wallet: walletAddress }).lean();

    let reputation = 'OBSERVED';
    let qualityScore = 0;
    let confidence = 0;
    let recencyWeight = 0;
    let discoverySource: 'FOMO' | 'ONCHAIN' | 'BOTH' = 'ONCHAIN';
    let firstDiscoveredBy: 'FOMO' | 'ONCHAIN' = 'ONCHAIN';

    if (profile) {
      // 1. Dynamic Reputation (matching EXACT production WalletReputation.ts thresholds)
      const totalTrades = profile.historicalParticipations || profile.tokensBought || 0;
      const winRate = profile.winRate20pct || 0;
      const medianROI = profile.medianROI24h || 0;

      if (totalTrades >= config.minTradesForElite && winRate >= 0.75 && medianROI >= 1.00) {
        reputation = 'ELITE';
      } else if (totalTrades >= config.minTradesForTrusted && winRate >= 0.60 && medianROI >= 0.50) {
        reputation = 'TRUSTED';
      } else if (winRate >= 0.40 && totalTrades >= config.minTradesForWatch) {
        reputation = 'WATCH';
      }

      // Quality: map from 0.0-1.0 to 0-100
      qualityScore = (profile.qualityScore || 0) * 100;
      
      // Confidence: use as is (0.0-1.0)
      confidence = profile.qualityConfidence || 0;
      
      // Recency: use existing decay calculation
      const lastActionAt = profile.lastOutcomeAt || profile.lastSeenAt;
      recencyWeight = WalletIntelligence.calculateRecencyWeight(lastActionAt);
      
      if (profile.discoveryMetadata) {
          discoverySource = profile.discoveryMetadata.discoverySource;
          firstDiscoveredBy = profile.discoveryMetadata.firstDiscoveredBy;
      }
    }

    // P0 FIX: Enrichment via Fomo (safe background/cached call)
    let fomoHandle: string | undefined;
    const fomoIdentity = await FomoDiscoveryProvider.resolveIdentity(walletAddress);
    if (fomoIdentity && fomoIdentity.handle) {
      fomoHandle = fomoIdentity.handle;
    }

    if (!item.uniqueBuyers.has(walletAddress)) {
      item.uniqueBuyers.set(walletAddress, { 
        reputation, timestamp: now, qualityScore, confidence, recencyWeight, 
        discoverySource, firstDiscoveredBy, fomoHandle 
      });
      item.lastSmartWalletAt = now;
      item.marketCapAtTrigger = marketCap; // Use latest MC
      this.buffer.set(mint, item);
      
      this.checkConvergence(item);
    }
  }

  private checkConvergence(item: ConvergenceBufferItem) {
    if (item.signaled) return;

    let eliteCount = 0;
    let trustedCount = 0;
    let totalSmart = 0;
    
    let sumQuality = 0;
    let maxQuality = 0;
    let combinedConfidence = 0;
    let weightedEvidence = 0;

    for (const buyer of item.uniqueBuyers.values()) {
      if (buyer.reputation === 'ELITE') eliteCount++;
      if (buyer.reputation === 'TRUSTED') trustedCount++;
      if (['ELITE', 'TRUSTED', 'OBSERVED'].includes(buyer.reputation)) totalSmart++;
      
      sumQuality += buyer.qualityScore;
      if (buyer.qualityScore > maxQuality) maxQuality = buyer.qualityScore;
      
      // Rough probabilistic combination: 1 - (1-c1)*(1-c2)...
      combinedConfidence = 1 - ((1 - combinedConfidence) * (1 - buyer.confidence));
      
      // Evidence is a blend of quality, confidence, and recency
      weightedEvidence += (buyer.qualityScore / 100) * buyer.confidence * buyer.recencyWeight;
    }

    const hasEnoughTotal = totalSmart >= this.MIN_SMART_WALLETS;
    const hasEnoughQuality = (eliteCount >= this.MIN_ELITE_WALLETS) || (trustedCount >= this.MIN_TRUSTED_WALLETS);

    // Apply Smart Wallet Intelligence filter (if enabled)
    let intelligencePass = true;
    if (config.smartWalletEnabled && totalSmart > 0) {
      const averageQuality = sumQuality / totalSmart;
      // We can add constraints based on config here if we want to veto based on low confidence/quality
      if (combinedConfidence < (config.smartWalletMinConfidence || 0.1)) {
        intelligencePass = false;
      }
    }

    if (hasEnoughTotal && hasEnoughQuality && intelligencePass) {
      item.signaled = true;
      this.buffer.set(item.mint, item);
      CacheManager.analysisLockCache.set(item.mint, true); // Lock to prevent duplicates

      logger.info(`[CONVERGENCE] Triggered for ${item.mint} with ${totalSmart} Smart Wallets. Max Q: ${maxQuality.toFixed(1)}, Conf: ${(combinedConfidence*100).toFixed(1)}%`);
      
      this.generateSnapshotAndValidate(item, sumQuality, maxQuality, combinedConfidence, weightedEvidence);
    }
  }

  private async generateSnapshotAndValidate(item: ConvergenceBufferItem, sumQuality: number, maxQuality: number, combinedConfidence: number, weightedEvidence: number) {
    // Create the Opportunity Snapshot
    const smartMoneyAttribution = Array.from(item.uniqueBuyers.entries()).map(([wallet, info]) => ({
      wallet,
      discoverySource: info.discoverySource,
      firstDiscoveredBy: info.firstDiscoveredBy,
      fomoHandle: info.fomoHandle
    }));

    const snapshot: OpportunitySnapshot = {
      mint: item.mint,
      timestamp: new Date(),
      tokenAge: 0, // Will be filled by OnChainValidator
      marketCap: item.marketCapAtTrigger,
      liquidity: 0,
      
      smartWalletCount: item.uniqueBuyers.size,
      eliteWalletCount: Array.from(item.uniqueBuyers.values()).filter(b => b.reputation === 'ELITE').length,
      trustedWalletCount: Array.from(item.uniqueBuyers.values()).filter(b => b.reputation === 'TRUSTED').length,
      
      averageQuality: item.uniqueBuyers.size > 0 ? (sumQuality / item.uniqueBuyers.size) : 0,
      maxQuality,
      combinedConfidence,
      weightedEvidence,
      
      firstSmartWalletAt: new Date(item.firstSmartWalletAt),
      lastSmartWalletAt: new Date(item.lastSmartWalletAt),
      convergenceWindowSeconds: (item.lastSmartWalletAt - item.firstSmartWalletAt) / 1000,
      
      smartMoneyAttribution
    };

    logger.info(`[CONVERGENCE_DECISION] Snapshot created for ${item.mint} | wallets=${snapshot.smartWalletCount} (HQ=${snapshot.eliteWalletCount+snapshot.trustedWalletCount}) | avgQ=${snapshot.averageQuality.toFixed(1)} | maxQ=${snapshot.maxQuality.toFixed(1)} | conf=${(snapshot.combinedConfidence*100).toFixed(1)}%`);

    // Pass to RPC Validator (Gatekeeper)
    try {
      await OnChainValidator.validateConvergence(snapshot);
    } catch (err: any) {
      logger.error(`[CONVERGENCE] Error triggering validation for ${item.mint}: ${err.message}`);
    }
  }

  private cleanupBuffer() {
    const now = Date.now();
    let removed = 0;
    for (const [mint, item] of this.buffer.entries()) {
      if (now - item.firstSmartWalletAt > this.CONVERGENCE_WINDOW_MS + 10000) {
        this.buffer.delete(mint);
        removed++;
      }
    }
    if (removed > 0) {
      logger.debug(`[CONVERGENCE] Cleaned ${removed} stale convergence windows. Current buffer size: ${this.buffer.size}`);
    }
  }

  private enforceBufferLimit() {
    let deleted = 0;
    const targetDeletes = Math.floor(this.MAX_BUFFER_SIZE * 0.1);
    for (const [mint, item] of this.buffer.entries()) {
      this.buffer.delete(mint);
      deleted++;
      if (deleted >= targetDeletes) break;
    }
    logger.warn(`[CONVERGENCE] Buffer limit exceeded. Evicted ${deleted} oldest entries.`);
  }
}

export const ConvergenceDetector = new ConvergenceDetectorService();
