import mongoose, { Schema, Document, Model } from 'mongoose';

export interface ISmartWalletTrade extends Document {
  address: string;
  mint: string;
  side: 'buy' | 'sell';
  amountSol: number;
  entryMarketCap: number;
  timestamp: Date;
}

const SmartWalletTradeSchema: Schema = new Schema({
  address: { type: String, required: true, index: true },
  mint: { type: String, required: true, index: true },
  side: { type: String, enum: ['buy', 'sell'], required: true },
  amountSol: { type: Number, required: true },
  entryMarketCap: { type: Number, required: true },
  timestamp: { type: Date, default: Date.now, expires: 90 * 24 * 60 * 60 }, // 90 days TTL
});

// Composite index for fetching latest trades of a wallet
SmartWalletTradeSchema.index({ address: 1, mint: 1, timestamp: -1 });

const SmartWalletTrade: Model<ISmartWalletTrade> = mongoose.models.SmartWalletTrade || mongoose.model<ISmartWalletTrade>('SmartWalletTrade', SmartWalletTradeSchema);

export default SmartWalletTrade;
