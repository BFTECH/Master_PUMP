import { logger } from '../../shared/logger';
import SmartWallet, { ISmartWallet } from '../../models/SmartWallet';
import SmartWalletTrade from '../../models/SmartWalletTrade';
import { FomoEnrichmentService } from './FomoEnrichmentService';
import { ConvergenceDetector } from './ConvergenceDetector';

interface LocalWalletStats {
  tradesObserved: number;
  lastSeen: number;
  // We can track early entries to promote an unknown wallet
  earlyEntries: number; 
}

export class WalletDiscoveryEngine {
  // Cheap local filter to avoid hitting Mongo for every single random bot wallet
  private static localCache = new Map<string, LocalWalletStats>();
  private static readonly MAX_CACHE_SIZE = 50000;
  private static readonly CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
  private static cleanupTimer: NodeJS.Timeout | null = null;

  // Cache for known SmartWallets to avoid DB hits on every trade
  private static knownSmartWallets = new Set<string>();

  public static initialize() {
    if (!this.cleanupTimer) {
      this.cleanupTimer = setInterval(() => this.cleanupCache(), 5 * 60 * 1000); // Clean every 5 mins
      logger.info('[WALLET_DISCOVERY] Initialized LRU cache with TTL cleanup.');
    }
  }

  public static async processTrade(walletAddress: string, tokenMint: string, isBuy: boolean, marketCap: number) {
    // 1. Fast Path: Known Smart Wallet
    if (this.knownSmartWallets.has(walletAddress)) {
      if (isBuy) {
        // Trigger convergence check
        ConvergenceDetector.registerSmartMoneyBuy(tokenMint, walletAddress, marketCap);
        
        // Log trade for performance tracking and ROI attribution
        SmartWalletTrade.create({
          address: walletAddress,
          mint: tokenMint,
          side: 'buy',
          amountSol: 0, // Omitted for performance, entry MC is what matters
          entryMarketCap: marketCap
        }).catch(() => {});
      }
      return;
    }

    // 2. Medium Path: Check Mongo if it's already a SmartWallet but not in local Set
    const existingWallet = await SmartWallet.findOne({ address: walletAddress }).lean();
    if (existingWallet) {
      this.knownSmartWallets.add(walletAddress);
      
      // Update its lastActive in background
      SmartWallet.updateOne({ address: walletAddress }, { $set: { lastActiveAt: new Date() } }).exec().catch(()=>{});

      if (isBuy) {
        // Log trade for performance tracking
        SmartWalletTrade.create({
          address: walletAddress,
          mint: tokenMint,
          side: 'buy',
          amountSol: 0,
          entryMarketCap: marketCap
        }).catch(() => {});

        if (existingWallet.reputation === 'ELITE' || existingWallet.reputation === 'TRUSTED') {
          ConvergenceDetector.registerSmartMoneyBuy(tokenMint, walletAddress, marketCap);
        }
      }
      return;
    }

    // 3. Slow Path: Wallet is completely unknown, apply Cheap Local Filtering
    this.handleUnknownWallet(walletAddress, isBuy, marketCap);
  }

  private static handleUnknownWallet(walletAddress: string, isBuy: boolean, marketCap: number) {
    const now = Date.now();
    let stats = this.localCache.get(walletAddress);
    
    if (!stats) {
      stats = { tradesObserved: 0, lastSeen: now, earlyEntries: 0 };
    }
    
    stats.tradesObserved += 1;
    stats.lastSeen = now;
    
    // Check if it's an early entry (e.g., MC < 80k)
    if (isBuy && marketCap > 0 && marketCap < 80000) {
      stats.earlyEntries += 1;
    }

    this.localCache.set(walletAddress, stats);
    this.enforceCacheLimit();

    // 4. Promotion Criteria: If an unknown wallet makes multiple early entries or trades often, promote to Mongo
    if (stats.earlyEntries >= 2 || stats.tradesObserved >= 10) {
      this.promoteToSmartWallet(walletAddress, stats);
    }
  }

  private static async promoteToSmartWallet(walletAddress: string, stats: LocalWalletStats) {
    this.localCache.delete(walletAddress); // Remove from local cache

    try {
      // Upsert to avoid race conditions
      await SmartWallet.updateOne(
        { address: walletAddress },
        {
          $setOnInsert: {
            chain: 'solana',
            reputation: 'OBSERVED',
            fomoClassification: 'UNKNOWN',
            tradesObserved: stats.tradesObserved,
            firstSeenAt: new Date(),
            lastActiveAt: new Date(),
          }
        },
        { upsert: true }
      );

      this.knownSmartWallets.add(walletAddress);
      logger.info(`[WALLET_DISCOVERY] Promoted candidate wallet ${walletAddress} to SmartWallet Registry.`);

      // 5. Asynchronously trigger FomoScan Enrichment
      FomoEnrichmentService.enqueueWallet(walletAddress);

    } catch (err: any) {
      logger.error(`[WALLET_DISCOVERY] Error promoting wallet ${walletAddress}: ${err.message}`);
    }
  }

  private static enforceCacheLimit() {
    if (this.localCache.size > this.MAX_CACHE_SIZE) {
      // Evict oldest (Map iterates in insertion order, but we can just clear 10% randomly or delete first entries)
      let deleted = 0;
      const targetDeletes = Math.floor(this.MAX_CACHE_SIZE * 0.1);
      for (const [key] of this.localCache) {
        this.localCache.delete(key);
        deleted++;
        if (deleted >= targetDeletes) break;
      }
      logger.warn(`[WALLET_DISCOVERY] Cache limit exceeded. Evicted ${deleted} oldest entries.`);
    }
  }

  private static cleanupCache() {
    const now = Date.now();
    let expired = 0;
    for (const [key, stats] of this.localCache.entries()) {
      if (now - stats.lastSeen > this.CACHE_TTL_MS) {
        this.localCache.delete(key);
        expired++;
      }
    }
    if (expired > 0) {
      logger.debug(`[WALLET_DISCOVERY] Cache cleanup: removed ${expired} stale wallets.`);
    }
  }
}
