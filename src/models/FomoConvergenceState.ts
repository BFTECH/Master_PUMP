import mongoose, { Schema, Document, Model } from 'mongoose';
import { BuyerInfo } from '../engines/smartMoney/ConvergenceDetector';

export interface IFomoConvergenceState extends Document {
  mint: string;
  tokenSymbol?: string;
  // Display name of the token. Lives in its own field so a restored
  // convergence keeps it without depending on the (Mixed) tokenIntelligence
  // blob — same reason tokenSymbol is here. Mongoose runs in strict mode, so a
  // `$set` for a path that is not declared here would be silently DROPPED.
  tokenName?: string;
  firstBuyAt: Date;
  lastBuyAt: Date;
  // Velocity bookkeeping (§12): when the 2nd / 3rd INDEPENDENT buyer arrived.
  // Enables later computation of timeToSecondBuyer / timeToThirdBuyer without
  // re-deriving from uniqueBuyers. Not used by the score yet.
  secondBuyerAt?: Date;
  thirdBuyerAt?: Date;
  uniqueBuyers: BuyerInfo[];
  marketCapAtTrigger: number;
  tokenIntelligence?: any; // Token Intelligence evidence (UNKNOWN-safe facts)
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
  quoteSpent: { type: Number },
  quoteSymbol: { type: String, default: 'SOL' },
  marketCap: { type: Number, required: true },
  qualityScore: { type: Number },
  walletConfidence: { type: Number },
  smartWalletReputation: { type: String },
  fomoVerified: { type: Boolean },
  winRate: { type: Number },
  tradesObserved: { type: Number },
  roi7d: { type: Number },
  roi30d: { type: Number },
  dataQuality: { type: String, enum: ['PROFILED', 'UNPROFILED'], required: true }
}, { _id: false });

const FomoConvergenceStateSchema: Schema = new Schema({
  mint: { type: String, required: true, unique: true, index: true },
  tokenSymbol: { type: String },
  tokenName: { type: String },
  firstBuyAt: { type: Date, required: true },
  lastBuyAt: { type: Date, required: true },
  secondBuyerAt: { type: Date },
  thirdBuyerAt: { type: Date },
  uniqueBuyers: [BuyerInfoSchema],
  marketCapAtTrigger: { type: Number, required: true },
  tokenIntelligence: { type: Schema.Types.Mixed },
  signaled: { type: Boolean, default: false },
  messageId: { type: Number },
  expiresAt: { type: Date, required: true }
}, {
  timestamps: true,
});

// TTL Index to automatically delete expired convergences (e.g. 30 mins)
FomoConvergenceStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const FomoConvergenceState: Model<IFomoConvergenceState> = mongoose.models.FomoConvergenceState || mongoose.model<IFomoConvergenceState>('FomoConvergenceState', FomoConvergenceStateSchema);
