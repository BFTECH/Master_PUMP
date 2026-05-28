import mongoose, { Schema, Document } from 'mongoose';

export interface ITokenMetric {
  timestamp: Date;
  marketcap: number;
  liquidity: number;
  holders: number;
  buyCount: number;
  sellCount: number;
  volume: number;
}

export interface IToken extends Document {
  mint: string;
  name: string;
  symbol: string;
  creator: string;
  marketcap: number;
  liquidity: number;
  holders: number;
  alphaScore: number;
  riskScore: number;
  buyVelocity: number;
  momentum: number;
  status: 'new' | 'watching' | 'graduated' | 'dead' | 'rugged';
  source: 'pumpportal' | 'pumpdev' | 'manual';
  metrics: ITokenMetric[];
  firstSeenAt: Date;
  lastUpdatedAt: Date;
  graduatedAt?: Date;
}

const TokenMetricSchema = new Schema<ITokenMetric>({
  timestamp: { type: Date, default: Date.now },
  marketcap: { type: Number, required: true },
  liquidity: { type: Number, required: true },
  holders: { type: Number, required: true },
  buyCount: { type: Number, default: 0 },
  sellCount: { type: Number, default: 0 },
  volume: { type: Number, default: 0 },
}, { _id: false });

const TokenSchema = new Schema<IToken>({
  mint: { type: String, required: true, unique: true, index: true },
  name: { type: String, required: true },
  symbol: { type: String, required: true },
  creator: { type: String, required: true, index: true },
  marketcap: { type: Number, default: 0 },
  liquidity: { type: Number, default: 0 },
  holders: { type: Number, default: 0 },
  alphaScore: { type: Number, default: 0, index: true },
  riskScore: { type: Number, default: 0, index: true },
  buyVelocity: { type: Number, default: 0 },
  momentum: { type: Number, default: 0 },
  status: { type: String, enum: ['new', 'watching', 'graduated', 'dead', 'rugged'], default: 'new', index: true },
  source: { type: String, enum: ['pumpportal', 'pumpdev', 'manual'], default: 'pumpportal' },
  metrics: { type: [TokenMetricSchema], default: [] },
  firstSeenAt: { type: Date, default: Date.now, index: true },
  lastUpdatedAt: { type: Date, default: Date.now },
  graduatedAt: { type: Date },
});

// TTL index to automatically purge dead or rugged tokens after 7 days
// mongoose allows creating TTL index by setting expires on a date field
TokenSchema.index({ status: 1, firstSeenAt: -1 });

export default mongoose.model<IToken>('Token', TokenSchema);
