import mongoose, { Schema, Document, Model } from 'mongoose';
import { BuyerInfo } from '../engines/smartMoney/ConvergenceDetector';

export interface IFomoConvergenceState extends Document {
  mint: string;
  tokenSymbol?: string;
  firstBuyAt: Date;
  lastBuyAt: Date;
  uniqueBuyers: BuyerInfo[];
  marketCapAtTrigger: number;
  signaled: boolean;
  messageId?: number;
  expiresAt: Date;
}

const BuyerInfoSchema = new Schema({
  wallet: { type: String, required: true },
  handle: { type: String, required: true },
  tiers: [{ type: String }],
  fomoRank: { type: Number },
  timestamp: { type: Date, required: true },
  solSpent: { type: Number, required: true },
  marketCap: { type: Number, required: true },
  qualityScore: { type: Number },
  walletConfidence: { type: Number },
  smartWalletReputation: { type: String },
  fomoVerified: { type: Boolean },
  winRate: { type: Number },
  roi7d: { type: Number },
  roi30d: { type: Number },
  dataQuality: { type: String, enum: ['PROFILED', 'UNPROFILED'], required: true }
}, { _id: false });

const FomoConvergenceStateSchema: Schema = new Schema({
  mint: { type: String, required: true, unique: true, index: true },
  tokenSymbol: { type: String },
  firstBuyAt: { type: Date, required: true },
  lastBuyAt: { type: Date, required: true },
  uniqueBuyers: [BuyerInfoSchema],
  marketCapAtTrigger: { type: Number, required: true },
  signaled: { type: Boolean, default: false },
  messageId: { type: Number },
  expiresAt: { type: Date, required: true }
}, {
  timestamps: true,
});

// TTL Index to automatically delete expired convergences (e.g. 30 mins)
FomoConvergenceStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const FomoConvergenceState: Model<IFomoConvergenceState> = mongoose.models.FomoConvergenceState || mongoose.model<IFomoConvergenceState>('FomoConvergenceState', FomoConvergenceStateSchema);
