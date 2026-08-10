import mongoose, { Schema, Document, Model } from 'mongoose';

export type SmartWalletReputation = 'UNKNOWN' | 'OBSERVED' | 'WATCH' | 'TRUSTED' | 'ELITE' | 'BLACKLISTED';
export type FomoClassification = 'FOMO_SMART_MONEY' | 'HIDDEN_SMART_MONEY' | 'FOMO_POPULAR' | 'UNKNOWN';

export interface ISmartWallet extends Document {
  address: string;
  chain: 'solana' | 'evm';
  
  // On-chain reputation
  reputation: SmartWalletReputation;
  tradesObserved: number;
  wins: number;
  losses: number;
  winRate: number; // wins / (wins + losses)
  avgROI: number;
  medianROI: number;
  earlyEntryRate: number; // % of trades where entryMC < 100k
  rugExposure: number; // % of trades that ended in a rug
  consistencyScore: number;
  
  // FOMO Identity (Optional/Enrichment)
  fomoClassification: FomoClassification;
  fomoHandle?: string;
  fomoDisplayName?: string;
  fomoFollowers?: number;
  fomoFollowing?: number;
  fomoAvatar?: string;
  fomoAsOf?: Date;
  
  // Internal tracking
  firstSeenAt: Date;
  lastActiveAt: Date;
  lastFomoCheckAt?: Date; // To handle cooldowns
  lastEvaluatedAt?: Date;
}

const SmartWalletSchema: Schema = new Schema({
  address: { type: String, required: true, unique: true, index: true },
  chain: { type: String, enum: ['solana', 'evm'], default: 'solana', index: true },
  
  reputation: { 
    type: String, 
    enum: ['UNKNOWN', 'OBSERVED', 'WATCH', 'TRUSTED', 'ELITE', 'BLACKLISTED'], 
    default: 'UNKNOWN',
    index: true 
  },
  tradesObserved: { type: Number, default: 0 },
  wins: { type: Number, default: 0 },
  losses: { type: Number, default: 0 },
  winRate: { type: Number, default: 0 },
  avgROI: { type: Number, default: 0 },
  medianROI: { type: Number, default: 0 },
  earlyEntryRate: { type: Number, default: 0 },
  rugExposure: { type: Number, default: 0 },
  consistencyScore: { type: Number, default: 0 },

  fomoClassification: {
    type: String,
    enum: ['FOMO_SMART_MONEY', 'HIDDEN_SMART_MONEY', 'FOMO_POPULAR', 'UNKNOWN'],
    default: 'UNKNOWN',
    index: true
  },
  fomoHandle: { type: String, index: true },
  fomoDisplayName: { type: String },
  fomoFollowers: { type: Number },
  fomoFollowing: { type: Number },
  fomoAvatar: { type: String },
  fomoAsOf: { type: Date },

  firstSeenAt: { type: Date, default: Date.now },
  lastActiveAt: { type: Date, default: Date.now, index: true },
  lastFomoCheckAt: { type: Date, index: true },
  lastEvaluatedAt: { type: Date, index: true }
}, {
  timestamps: true,
});

// Indexes for fast querying
SmartWalletSchema.index({ reputation: 1, winRate: -1 });
SmartWalletSchema.index({ fomoClassification: 1 });
SmartWalletSchema.index({ lastFomoCheckAt: 1 }, { sparse: true });

const SmartWallet: Model<ISmartWallet> = mongoose.models.SmartWallet || mongoose.model<ISmartWallet>('SmartWallet', SmartWalletSchema);

export default SmartWallet;
