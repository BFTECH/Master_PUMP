import mongoose, { Schema, Document, Model } from 'mongoose';

export type SmartWalletReputation = 'UNKNOWN' | 'OBSERVED' | 'WATCH' | 'TRUSTED' | 'ELITE' | 'BLACKLISTED';
export type FomoClassification = 'FOMO_SMART_MONEY' | 'HIDDEN_SMART_MONEY' | 'FOMO_POPULAR' | 'UNKNOWN';

export interface WalletDiscoveryMetadata {
  discoverySource: 'FOMO' | 'ONCHAIN' | 'BOTH';
  fomoHandle?: string;
  fomoIdentityResolved?: boolean;
  fomoResolvedAt?: Date;
  firstDiscoveredAt: Date;
  firstDiscoveredBy: 'FOMO' | 'ONCHAIN';
  discoveryEvents?: Array<{
    source: 'FOMO' | 'ONCHAIN';
    timestamp: Date;
    handle?: string;
  }>;
}

export interface ISmartWallet extends Document {
  address: string;
  wallet?: string;
  chain: 'solana' | 'evm';
  
  // On-chain reputation
  reputation: SmartWalletReputation;
  tradesObserved: number;
  resolvedTrades: number;
  wins: number;
  losses: number;
  winRate: number; // wins / (wins + losses)

  // LIVE / honest metrics (current ROI, not historical peak)
  winRateLive: number;
  winsLive: number;
  lossesLive: number;
  avgRoiLive: number;
  medianRoiLive: number;
  evaluatedBuys: number;  // live wins + live losses
  unresolvedBuys: number; // buys sin outcome de ROI en la ventana
  
  realizedPnL: number;
  avgROI: number;
  medianROI: number;
  profitFactor: number;
  
  earlyEntryRate: number; // % of trades where entryMC < 100k
  graduationRate: number; // % of trades that graduated to Raydium
  rugExposure: number; // % of trades that ended in a rug
  serialDeployerExposure: number; // % of trades with known serial deployers
  
  averageHoldingTime: number; // in seconds
  medianHoldingTime: number; // in seconds
  consistencyScore: number;
  
  // Wallet Intelligence Scoring
  qualityScore: number;
  confidence: number;
  
  roi7d: number;
  roi30d: number;
  roi90d: number;
  
  // FOMO Identity (Optional/Enrichment)
  fomoClassification: FomoClassification;
  fomoHandle?: string;
  fomoDisplayName?: string;
  fomoFollowers?: number;
  fomoFollowing?: number;
  fomoAvatar?: string;
  fomoAsOf?: Date;
  
  // New Strict Attribution
  discoveryMetadata?: WalletDiscoveryMetadata;
  
  // Internal tracking
  trackingEnabled: boolean;
  firstSeenAt: Date;
  lastActiveAt: Date;
  lastTradeAt?: Date;
  lastFomoCheckAt?: Date; // To handle cooldowns
  lastEvaluatedAt?: Date;
}

const SmartWalletSchema: Schema = new Schema({
  address: { type: String, required: true, unique: true, index: true },
  wallet: { type: String, index: true, sparse: true },
  chain: { type: String, enum: ['solana', 'evm'], default: 'solana', index: true },
  
  reputation: { 
    type: String, 
    enum: ['UNKNOWN', 'OBSERVED', 'WATCH', 'TRUSTED', 'ELITE', 'BLACKLISTED'], 
    default: 'UNKNOWN',
    index: true 
  },
  tradesObserved: { type: Number, default: 0 },
  resolvedTrades: { type: Number, default: 0 },
  wins: { type: Number, default: 0 },
  losses: { type: Number, default: 0 },
  winRate: { type: Number, default: 0 },

  // LIVE / honest metrics — win/loss judged by CURRENT ROI (latestRoi), not
  // historical peak. A token that spiked then collapsed -90% is a LOSS here,
  // while legacy wins/losses (peak-based) still count it as a win.
  winRateLive: { type: Number, default: 0 },
  winsLive: { type: Number, default: 0 },
  lossesLive: { type: Number, default: 0 },
  avgRoiLive: { type: Number, default: 0 },
  medianRoiLive: { type: Number, default: 0 },
  evaluatedBuys: { type: Number, default: 0 },   // live wins + live losses
  unresolvedBuys: { type: Number, default: 0 },  // buys sin outcome de ROI en la ventana
  
  realizedPnL: { type: Number, default: 0 },
  avgROI: { type: Number, default: 0 },
  medianROI: { type: Number, default: 0 },
  profitFactor: { type: Number, default: 0 },
  
  earlyEntryRate: { type: Number, default: 0 },
  graduationRate: { type: Number, default: 0 },
  rugExposure: { type: Number, default: 0 },
  serialDeployerExposure: { type: Number, default: 0 },
  
  averageHoldingTime: { type: Number, default: 0 },
  medianHoldingTime: { type: Number, default: 0 },
  consistencyScore: { type: Number, default: 0 },

  qualityScore: { type: Number, default: 0, index: true },
  confidence: { type: Number, default: 0 },
  
  roi7d: { type: Number, default: 0 },
  roi30d: { type: Number, default: 0 },
  roi90d: { type: Number, default: 0 },

  fomoClassification: {
    type: String,
    enum: ['FOMO_SMART_MONEY', 'HIDDEN_SMART_MONEY', 'FOMO_POPULAR', 'UNKNOWN'],
    default: 'UNKNOWN'
  },
  fomoHandle: { type: String, index: true },
  fomoDisplayName: { type: String },
  fomoFollowers: { type: Number },
  fomoFollowing: { type: Number },
  fomoAvatar: { type: String },
  fomoAsOf: { type: Date },

  discoveryMetadata: {
    discoverySource: { type: String, enum: ['FOMO', 'ONCHAIN', 'BOTH'], default: 'ONCHAIN' },
    fomoHandle: { type: String },
    fomoIdentityResolved: { type: Boolean, default: false },
    fomoResolvedAt: { type: Date },
    firstDiscoveredAt: { type: Date, default: Date.now },
    firstDiscoveredBy: { type: String, enum: ['FOMO', 'ONCHAIN'], default: 'ONCHAIN' },
    discoveryEvents: [{
      source: { type: String, enum: ['FOMO', 'ONCHAIN'], required: true },
      timestamp: { type: Date, default: Date.now },
      handle: { type: String }
    }]
  },

  firstSeenAt: { type: Date, default: Date.now },
  lastActiveAt: { type: Date, default: Date.now, index: true },
  lastTradeAt: { type: Date, index: true },
  lastFomoCheckAt: { type: Date },
  lastEvaluatedAt: { type: Date, index: true },

  trackingEnabled: { type: Boolean, default: true, index: true }
}, {
  timestamps: true,
});

// Indexes for fast querying
SmartWalletSchema.index({ reputation: 1, winRate: -1 });
SmartWalletSchema.index({ fomoClassification: 1 });
SmartWalletSchema.index({ lastFomoCheckAt: 1 }, { sparse: true });

const SmartWallet: Model<ISmartWallet> = mongoose.models.SmartWallet || mongoose.model<ISmartWallet>('SmartWallet', SmartWalletSchema);

export default SmartWallet;
