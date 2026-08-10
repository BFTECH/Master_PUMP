import mongoose, { Schema, Document } from 'mongoose';
import { WalletDiscoveryMetadata } from './SmartWallet';

export interface IWalletProfile extends Document {
  wallet: string;
  tokensBought: number;
  graduatedTokensBought: number;
  deadTokensBought: number;
  rugTokensBought: number;
  avgROI24h: number;
  medianROI24h: number;
  winRate20pct: number;
  avgHoldMinutes: number;
  avgEntryMarketCap: number;
  totalPnL: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  lastOutcomeAt: Date;
  historicalParticipations: number;
  last30dParticipations: number;
  recentWinRate20pct: number;
  recentAvgROI24h: number;
  recent90dSuccessRate: number;
  qualityScore: number;
  qualityConfidence: number;
  history: {
    roi24h: number;
    outcome: 'graduated' | 'dead' | 'rugged';
    timestamp: Date;
  }[];
  discoveryMetadata?: WalletDiscoveryMetadata;
}

const WalletProfileSchema = new Schema<IWalletProfile>({
  wallet: { type: String, required: true, unique: true, index: true },
  tokensBought: { type: Number, default: 0 },
  graduatedTokensBought: { type: Number, default: 0 },
  deadTokensBought: { type: Number, default: 0 },
  rugTokensBought: { type: Number, default: 0 },
  avgROI24h: { type: Number, default: 0 },
  medianROI24h: { type: Number, default: 0 },
  winRate20pct: { type: Number, default: 0 },
  avgHoldMinutes: { type: Number, default: 0 },
  avgEntryMarketCap: { type: Number, default: 0 },
  totalPnL: { type: Number, default: 0 },
  firstSeenAt: { type: Date, default: Date.now },
  lastSeenAt: { type: Date, default: Date.now },
  lastOutcomeAt: { type: Date, default: Date.now },
  historicalParticipations: { type: Number, default: 0 },
  last30dParticipations: { type: Number, default: 0 },
  recentWinRate20pct: { type: Number, default: 0 },
  recentAvgROI24h: { type: Number, default: 0 },
  recent90dSuccessRate: { type: Number, default: 0 },
  qualityScore: { type: Number, default: 0 },
  qualityConfidence: { type: Number, default: 0 },
  history: [{
    roi24h: { type: Number, required: true },
    outcome: { type: String, enum: ['graduated', 'dead', 'rugged'], required: true },
    timestamp: { type: Date, default: Date.now }
  }],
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
  }
});

export default mongoose.model<IWalletProfile>('WalletProfile', WalletProfileSchema);
