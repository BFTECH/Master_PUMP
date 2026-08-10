import { logger } from '../../shared/logger';
import SmartWallet from '../../models/SmartWallet';
import SmartWalletTrade from '../../models/SmartWalletTrade';
import { FomoEnrichmentService } from '../smartMoney/FomoEnrichmentService';
import { ConvergenceDetector } from '../smartMoney/ConvergenceDetector';
import { ISmartMoneyDiscoverySource } from './ISmartMoneyDiscoverySource';

interface LocalWalletStats {
  tradesObserved: number;
  lastSeen: number;
  earlyEntries: number; 
}

export class OnChainDiscoverySourceService implements ISmartMoneyDiscoverySource {
  private localCache = new Map<string, LocalWalletStats>();
  private readonly MAX_CACHE_SIZE = 50000;
  private readonly CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
  private cleanupTimer: NodeJS.Timeout | null = null;
  private knownSmartWallets = new Set<string>();

  public start() {
    if (!this.cleanupTimer) {
      this.cleanupTimer = setInterval(() => this.cleanupCache(), 5 * 60 * 1000);
      logger.info('[ONCHAIN_DISCOVERY] Initialized LRU cache with TTL cleanup.');
    }
  }

  public stop() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
      logger.info('[ONCHAIN_DISCOVERY] Stopped.');
    }
  }

  public async processTrade(walletAddress: string, tokenMint: string, isBuy: boolean, marketCap: number) {
    if (this.knownSmartWallets.has(walletAddress)) {
      if (isBuy) {
        ConvergenceDetector.registerSmartMoneyBuy(tokenMint, walletAddress, marketCap);
        SmartWalletTrade.create({
          address: walletAddress, mint: tokenMint, side: 'buy', amountSol: 0, entryMarketCap: marketCap
        }).catch(() => {});
      }
      return;
    }

    const existingWallet = await SmartWallet.findOne({ address: walletAddress }).lean();
    if (existingWallet) {
      this.knownSmartWallets.add(walletAddress);
      SmartWallet.updateOne({ address: walletAddress }, { $set: { lastActiveAt: new Date() } }).exec().catch(()=>{});

      if (isBuy) {
        SmartWalletTrade.create({
          address: walletAddress, mint: tokenMint, side: 'buy', amountSol: 0, entryMarketCap: marketCap
        }).catch(() => {});

        if (existingWallet.reputation === 'ELITE' || existingWallet.reputation === 'TRUSTED') {
          ConvergenceDetector.registerSmartMoneyBuy(tokenMint, walletAddress, marketCap);
        }
      }
      return;
    }

    this.handleUnknownWallet(walletAddress, isBuy, marketCap);
  }

  private handleUnknownWallet(walletAddress: string, isBuy: boolean, marketCap: number) {
    const now = Date.now();
    let stats = this.localCache.get(walletAddress);
    
    if (!stats) {
      stats = { tradesObserved: 0, lastSeen: now, earlyEntries: 0 };
    }
    
    stats.tradesObserved += 1;
    stats.lastSeen = now;
    
    if (isBuy && marketCap > 0 && marketCap < 80000) {
      stats.earlyEntries += 1;
    }

    this.localCache.set(walletAddress, stats);
    this.enforceCacheLimit();

    if (stats.earlyEntries >= 2 || stats.tradesObserved >= 10) {
      this.promoteToSmartWallet(walletAddress, stats);
    }
  }

  private async promoteToSmartWallet(walletAddress: string, stats: LocalWalletStats) {
    this.localCache.delete(walletAddress);

    try {
      const now = new Date();
      await SmartWallet.updateOne(
        { address: walletAddress },
        {
          $setOnInsert: {
            chain: 'solana',
            reputation: 'OBSERVED',
            fomoClassification: 'UNKNOWN',
            tradesObserved: stats.tradesObserved,
            firstSeenAt: now,
            lastActiveAt: now,
            discoveryMetadata: {
                discoverySource: 'ONCHAIN',
                firstDiscoveredBy: 'ONCHAIN',
                firstDiscoveredAt: now,
                fomoIdentityResolved: false,
                discoveryEvents: [{ source: 'ONCHAIN', timestamp: now }]
            }
          }
        },
        { upsert: true }
      );

      this.knownSmartWallets.add(walletAddress);
      logger.info(`[ONCHAIN_DISCOVERY] Promoted candidate wallet ${walletAddress} to SmartWallet Registry.`);

      // Fomo Enrichment policy check (asynchronously trigger)
      FomoEnrichmentService.enqueueWallet(walletAddress);

    } catch (err: any) {
      logger.error(`[ONCHAIN_DISCOVERY] Error promoting wallet ${walletAddress}: ${err.message}`);
    }
  }

  private enforceCacheLimit() {
    if (this.localCache.size > this.MAX_CACHE_SIZE) {
      let deleted = 0;
      const targetDeletes = Math.floor(this.MAX_CACHE_SIZE * 0.1);
      for (const [key] of this.localCache) {
        this.localCache.delete(key);
        deleted++;
        if (deleted >= targetDeletes) break;
      }
    }
  }

  private cleanupCache() {
    const now = Date.now();
    for (const [key, stats] of this.localCache.entries()) {
      if (now - stats.lastSeen > this.CACHE_TTL_MS) {
        this.localCache.delete(key);
      }
    }
  }
}

export const OnChainDiscoverySource = new OnChainDiscoverySourceService();
