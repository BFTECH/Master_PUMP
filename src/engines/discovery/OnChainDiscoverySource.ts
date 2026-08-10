import { logger } from '../../shared/logger';
import SmartWallet from '../../models/SmartWallet';
import WalletProfile from '../../models/WalletProfile';
import SmartWalletTrade from '../../models/SmartWalletTrade';
import { FomoEnrichmentService } from '../smartMoney/FomoEnrichmentService';
import { ConvergenceDetector } from '../smartMoney/ConvergenceDetector';
import { ISmartMoneyDiscoverySource } from './ISmartMoneyDiscoverySource';

export type ResolvedReputation = 'ELITE' | 'TRUSTED' | 'OBSERVED' | 'unknown';

export interface ResolvedWalletIntelligence {
  address: string;
  reputation: ResolvedReputation;
  source: 'walletprofile' | 'smartwallet' | 'unknown';
  profile?: any;
  smartWallet?: any;
}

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

  /**
   * Unified Wallet Intelligence Resolution Hierarchy:
   * 1. WalletProfile (Primary Authority)
   * 2. SmartWallet (Fallback: address or legacy wallet field)
   * 3. Unknown wallet
   */
  public async resolveWalletIntelligence(walletAddress: string): Promise<ResolvedWalletIntelligence> {
    const address = walletAddress ? walletAddress.trim() : '';
    if (!address) {
      return { address: '', reputation: 'unknown', source: 'unknown' };
    }

    // 1. Primary Authority: WalletProfile
    try {
      const profile = await WalletProfile.findOne({ wallet: address }).lean();
      if (profile) {
        const historicalParticipations = profile.historicalParticipations || profile.tokensBought || 0;
        const winRate = profile.winRate20pct || 0;
        const medianROI = profile.medianROI24h || 0;

        let reputation: ResolvedReputation = 'OBSERVED';
        if (historicalParticipations >= 5 && winRate >= 0.75 && medianROI >= 1.00) {
          reputation = 'ELITE';
        } else if (historicalParticipations >= 3 && winRate >= 0.60 && medianROI >= 0.50) {
          reputation = 'TRUSTED';
        }

        return { address, reputation, source: 'walletprofile', profile };
      }
    } catch (err: any) {
      logger.error(`[ONCHAIN_DISCOVERY] WalletProfile lookup error for ${address}:`, err?.message || err);
    }

    // 2. Secondary Fallback: SmartWallet (address or legacy wallet field)
    try {
      const sw: any = await SmartWallet.findOne({
        $or: [{ address }, { wallet: address }]
      }).lean();

      if (sw) {
        let reputation: ResolvedReputation = 'OBSERVED';
        if (sw.reputation === 'ELITE' || sw.reputation === 'TRUSTED') {
          reputation = sw.reputation;
        }
        return { address, reputation, source: 'smartwallet', smartWallet: sw };
      }
    } catch (err: any) {
      logger.error(`[ONCHAIN_DISCOVERY] SmartWallet lookup error for ${address}:`, err?.message || err);
    }

    // 3. Fallback: Unknown wallet
    return { address, reputation: 'unknown', source: 'unknown' };
  }

  public async processTrade(walletAddress: string, tokenMint: string, isBuy: boolean, marketCap: number) {
    const cleanAddress = walletAddress ? walletAddress.trim() : '';
    if (!cleanAddress) return;

    // 1. Fast-path: Only for previously verified ELITE or TRUSTED wallets
    if (this.knownSmartWallets.has(cleanAddress)) {
      if (isBuy) {
        ConvergenceDetector.registerSmartMoneyBuy(tokenMint, cleanAddress, marketCap);
        SmartWalletTrade.create({
          address: cleanAddress, mint: tokenMint, side: 'buy', amountSol: 0, entryMarketCap: marketCap
        }).catch(() => {});
      }
      return;
    }

    // 2. Unified Wallet Intelligence Resolution
    const intel = await this.resolveWalletIntelligence(cleanAddress);

    if (intel.reputation === 'ELITE' || intel.reputation === 'TRUSTED') {
      // Bounded capacity for fast-path Set (max 10,000) to prevent RAM inflation on VPS
      if (this.knownSmartWallets.size >= 10000) {
        const oldest = this.knownSmartWallets.values().next().value;
        if (oldest) this.knownSmartWallets.delete(oldest);
      }
      this.knownSmartWallets.add(cleanAddress);

      logger.info(`[SMART_WALLET] Resolved wallet ${cleanAddress} via ${intel.source} as ${intel.reputation}`);

      // Best effort update of lastActiveAt / reputation in SmartWallet (never blocks hot path)
      SmartWallet.updateOne(
        { $or: [{ address: cleanAddress }, { wallet: cleanAddress }] },
        { $set: { lastActiveAt: new Date(), reputation: intel.reputation } }
      ).exec().catch(() => {});

      if (isBuy) {
        logger.info(`[CONVERGENCE] registerSmartMoneyBuy wallet=${cleanAddress} reputation=${intel.reputation}`);
        ConvergenceDetector.registerSmartMoneyBuy(tokenMint, cleanAddress, marketCap);
        SmartWalletTrade.create({
          address: cleanAddress, mint: tokenMint, side: 'buy', amountSol: 0, entryMarketCap: marketCap
        }).catch(() => {});
      }
      return;
    }

    if (intel.source === 'smartwallet') {
      // Best effort update for known OBSERVED SmartWallet record
      SmartWallet.updateOne(
        { $or: [{ address: cleanAddress }, { wallet: cleanAddress }] },
        { $set: { lastActiveAt: new Date() } }
      ).exec().catch(() => {});
      return;
    }

    // 3. Unknown wallet processing
    this.handleUnknownWallet(cleanAddress, isBuy, marketCap);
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
