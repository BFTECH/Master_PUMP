import { FomoTier, IFomoIdentity } from '../../models/FomoIdentity';

/**
 * Projection of a FOMO-tracked wallet for the realtime monitor.
 * Built dynamically from FomoIdentity + SmartWallet + FomoTraderRanking.
 * NOT persisted as a collection.
 */
export interface FomoTrackedWallet {
  wallet: string;
  handle: string;
  displayName?: string;
  tiers: FomoTier[];
  verified: boolean;
  active: boolean;

  // Verification
  verificationSource?: 'fomoscan_extension' | 'fomoscan_api' | 'manual' | 'unknown';
  isSmartMoney: boolean; // verified=true AND reputation∈{ELITE,TRUSTED}

  // FOMO social
  fomoRank?: number;
  fomoRankPeriod?: string;
  fomoFollowers?: number;

  // Our on-chain performance (from SmartWallet)
  ourPerformance?: {
    realizedPnL?: number;
    winRate?: number;
    medianROI?: number;
    reputation?: string;
    qualityScore?: number;
    confidence?: number;
    roi7d?: number;
    roi30d?: number;
  };

  lastResolvedAt: Date;
  fomoAsOf?: Date;
}

/**
 * Internal event emitted when a FOMO-tracked wallet makes a BUY.
 * This is NOT a trade order — it's a detection event.
 */
export interface FomoBuyEvent {
  wallet: string;
  handle: string;
  signature: string;
  slot: number;
  timestamp: Date;

  tokenMint: string;
  tokenSymbol?: string;
  tokenName?: string;
  baseAmount?: number;
  quoteSpent?: number;
  quoteSymbol?: 'SOL' | 'USDC' | 'USDT';
  tokenAmount?: number;

  marketCap?: number;
  liquidity?: number;
  price?: number;

  tiers: FomoTier[];
  fomoRank?: number;
  followers?: number; // fomo.family follower count (influence signal)

  // ── Detector context (for BuyEventStore observability) ────────────────
  confidence?: 'HIGH' | 'MEDIUM' | 'NONE';
  detectionReason?: string;
  swapProgramDetected?: boolean;
  swapProgram?: string;

  // ── Identity context (from FomoTrackedWallet, in-memory) ─────────────
  fomoVerified?: boolean;
  smartWalletReputation?: string;
  qualityScore?: number;
  walletConfidence?: number;
  winRate?: number;
  tradesObserved?: number;
  roi7d?: number;
  roi30d?: number;

  // Latency metrics
  detectionLatencyMs?: number;

  // Source of the signal (e.g. 'fomo_wallet_monitor' | 'fomo_feed_signal')
  source?: string;
}

/**
 * Every `FomoBuyRecord.source` that can produce a Telegram signal. Any report
 * that measures "the signals" MUST filter on this whole set: filtering on the
 * feed alone hid the on-chain monitor, which is the authoritative realtime
 * path today (the scraper is parked), so the report read "no signals" while
 * the channel kept alerting.
 */
export const FOMO_SIGNAL_SOURCES = ['fomo_feed_signal', 'fomo_wallet_monitor'] as const;
