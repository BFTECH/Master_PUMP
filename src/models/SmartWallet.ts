import mongoose, { Schema, Document } from 'mongoose';

export interface ISmartWallet extends Document {
  wallet: string;
  label?: string;
  winrate: number;
  profitability: number;
  avgHoldTime: number;
  tokensPumped: number;
  tokensRugged: number;
  entryScore: number;
  rugAssociationScore: number;
  totalTrades: number;
  lastTradeAt: Date;
  firstSeenAt: Date;
  clusterId?: string;
  fundingWallet?: string;
  tags: string[];
}

const SmartWalletSchema = new Schema<ISmartWallet>({
  wallet: { type: String, required: true, unique: true, index: true },
  label: { type: String },
  winrate: { type: Number, default: 0 },
  profitability: { type: Number, default: 0 },
  avgHoldTime: { type: Number, default: 0 }, // in seconds
  tokensPumped: { type: Number, default: 0 },
  tokensRugged: { type: Number, default: 0 },
  entryScore: { type: Number, default: 0, index: true },
  rugAssociationScore: { type: Number, default: 0 },
  totalTrades: { type: Number, default: 0 },
  lastTradeAt: { type: Date, default: Date.now },
  firstSeenAt: { type: Date, default: Date.now },
  clusterId: { type: String, index: true },
  fundingWallet: { type: String, index: true },
  tags: { type: [String], default: [], index: true },
});

export default mongoose.model<ISmartWallet>('SmartWallet', SmartWalletSchema);
