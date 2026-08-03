import mongoose, { Schema, Document } from 'mongoose';

export interface ITrade extends Document {
  wallet: string;
  mint: string;
  side: 'buy' | 'sell';
  amountSol: number;
  amountToken: number;
  timestamp: Date;
  source: 'pumpportal' | 'pumpdev' | 'meteora';
  txSignature?: string;
}

const TradeSchema = new Schema<ITrade>({
  wallet: { type: String, required: true },
  mint: { type: String, required: true },
  side: { type: String, enum: ['buy', 'sell'], required: true },
  amountSol: { type: Number, required: true },
  amountToken: { type: Number, required: true },
  timestamp: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 }, // 30 days TTL
  source: { type: String, enum: ['pumpportal', 'pumpdev', 'meteora'], required: true },
  txSignature: { type: String },
});

// Indexes for query performance
TradeSchema.index({ wallet: 1, timestamp: -1 });
TradeSchema.index({ mint: 1, timestamp: -1 });
TradeSchema.index({ mint: 1, wallet: 1 });
TradeSchema.index({ txSignature: 1 }, { sparse: true });

export default mongoose.model<ITrade>('Trade', TradeSchema);
