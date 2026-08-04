import mongoose, { Schema, Document } from 'mongoose';

export interface ITraceFeatures {
  walletScore: number;
  qualityScore: number;
  momentumScore: number;
  socialScore: number;
  liquidityScore: number;
  distributionScore: number;
  marketCapScore: number;
}

export interface ITraceGates {
  momentumPassed: boolean;
  walletPassed: boolean;
  rugPassed: boolean;
  liquidityPassed: boolean;
}

export interface ITraceThresholds {
  earlyThreshold: number;
  hcThreshold: number;
}

export enum TokenOutcome {
  UNKNOWN = 'UNKNOWN',
  RUG = 'RUG',
  DEAD = 'DEAD',
  SURVIVED = 'SURVIVED',
  WINNER = 'WINNER',
  MOONSHOT = 'MOONSHOT'
}

export enum RejectReason {
  LOW_ALPHA = 'LOW_ALPHA',
  RUG_RISK = 'RUG_RISK',
  LOW_MOMENTUM = 'LOW_MOMENTUM',
  LOW_LIQUIDITY = 'LOW_LIQUIDITY',
  BAD_DISTRIBUTION = 'BAD_DISTRIBUTION',
  BAD_WALLETS = 'BAD_WALLETS',
  AGE_TOO_HIGH = 'AGE_TOO_HIGH',
  REGIME_BLOCKED = 'REGIME_BLOCKED'
}

export interface ISnapshot {
  rawScore: number;
  finalScore: number;
  timestamp: Date;
  features: ITraceFeatures;
  gates: ITraceGates;
  thresholds: ITraceThresholds;
  regime: string;
  rejectReasons: RejectReason[];
}

export interface IDecisionTrace extends Document {
  token: string;
  timestamp: Date;
  needsRoiResolution: boolean;
  roi24h?: number;
  alertId?: mongoose.Types.ObjectId;

  first: ISnapshot;
  best: ISnapshot;
  last: ISnapshot;

  firstSignalGenerated: 'none' | 'early' | 'high';
  highestSignalReached: 'none' | 'early' | 'high';
  timeToFirstAlertMs?: number;
  timeToHighConvictionMs?: number;

  finalOutcome: TokenOutcome;
  maxObservedRoi24h: number;
  maxObservedMc: number;
  timeToPeakMs: number;

  marketcapAtDecision: number;
  tokenAgeAtDecisionMs: number;
  liquidityAtDecision: number;
  uniqueBuyersAtDecision: number;

  crossTokenCorrelation: number;
  lateFpr: number;
  walletOverlap: number;
  marketMomentum: number;

  riskGamma: number;
  rugProbability: number;
  riskTier: 'LOW' | 'MEDIUM' | 'HIGH';

  analysisLatencyMs: number;
  ageAtBestScoreMs: number;

  isShadowSignal?: boolean;
  shadowSignalType?: string;
}

const FeatureSchema = new Schema<ITraceFeatures>({
  walletScore: { type: Number, required: true },
  qualityScore: { type: Number, required: true },
  momentumScore: { type: Number, required: true },
  socialScore: { type: Number, required: true },
  liquidityScore: { type: Number, required: true },
  distributionScore: { type: Number, required: true },
  marketCapScore: { type: Number, required: true }
}, { _id: false });

const GateSchema = new Schema<ITraceGates>({
  momentumPassed: { type: Boolean, required: true },
  walletPassed: { type: Boolean, required: true },
  rugPassed: { type: Boolean, required: true },
  liquidityPassed: { type: Boolean, required: true }
}, { _id: false });

const ThresholdSchema = new Schema<ITraceThresholds>({
  earlyThreshold: { type: Number, required: true },
  hcThreshold: { type: Number, required: true }
}, { _id: false });

const SnapshotSchema = new Schema<ISnapshot>({
  rawScore: { type: Number, required: true },
  finalScore: { type: Number, required: true },
  timestamp: { type: Date, required: true },
  features: { type: FeatureSchema, required: true },
  gates: { type: GateSchema, required: true },
  thresholds: { type: ThresholdSchema, required: true },
  regime: { type: String, required: true },
  rejectReasons: { type: [String], enum: Object.values(RejectReason), default: [] }
}, { _id: false });

const DecisionTraceSchema = new Schema<IDecisionTrace>({
  token: { type: String, required: true, unique: true, index: true },
  timestamp: { type: Date, default: Date.now },
  needsRoiResolution: { type: Boolean, default: true, index: true },
  roi24h: { type: Number, index: true },
  alertId: { type: Schema.Types.ObjectId, index: true },

  first: { type: SnapshotSchema, required: true },
  best: { type: SnapshotSchema, required: true },
  last: { type: SnapshotSchema, required: true },

  firstSignalGenerated: { type: String, enum: ['none', 'early', 'high'], default: 'none' },
  highestSignalReached: { type: String, enum: ['none', 'early', 'high'], default: 'none', index: true },
  timeToFirstAlertMs: { type: Number },
  timeToHighConvictionMs: { type: Number, index: true },

  finalOutcome: { type: String, enum: Object.values(TokenOutcome), default: TokenOutcome.UNKNOWN, index: true },
  maxObservedRoi24h: { type: Number, default: 0, index: true },
  maxObservedMc: { type: Number, default: 0 },
  timeToPeakMs: { type: Number, default: 0 },

  marketcapAtDecision: { type: Number, default: 0 },
  tokenAgeAtDecisionMs: { type: Number, default: 0 },
  liquidityAtDecision: { type: Number, default: 0 },
  uniqueBuyersAtDecision: { type: Number, default: 0 },

  crossTokenCorrelation: { type: Number, default: 0 },
  lateFpr: { type: Number, default: 0 },
  walletOverlap: { type: Number, default: 0 },
  marketMomentum: { type: Number, default: 0 },

  riskGamma: { type: Number, default: 0 },
  rugProbability: { type: Number, default: 0 },
  riskTier: { type: String, enum: ['LOW', 'MEDIUM', 'HIGH'], default: 'LOW' },

  analysisLatencyMs: { type: Number, default: 0 },
  ageAtBestScoreMs: { type: Number, default: 0 },

  isShadowSignal: { type: Boolean, default: false, index: true },
  shadowSignalType: { type: String, index: true }
});

// Configure TTL index (60 days retention)
DecisionTraceSchema.index({ timestamp: 1 }, { expireAfterSeconds: 60 * 24 * 60 * 60 });

// Compound indexes
DecisionTraceSchema.index({ highestSignalReached: 1, finalOutcome: 1 });
DecisionTraceSchema.index({ 'best.finalScore': -1, roi24h: 1 });
DecisionTraceSchema.index({ needsRoiResolution: 1, roi24h: 1 });
DecisionTraceSchema.index({ needsRoiResolution: 1, 'first.timestamp': 1 });

const model = mongoose.models.DecisionTrace || mongoose.model<IDecisionTrace>('DecisionTrace', DecisionTraceSchema);
export default model as mongoose.Model<IDecisionTrace>;
