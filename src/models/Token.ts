import mongoose, { Schema, Document } from 'mongoose';

export interface ITokenMetric {
  timestamp: Date;
  marketcap: number;
  liquidity: number;
  holders: number;
  buyCount: number;
  sellCount: number;
  volume: number;
  alphaScore?: number; // State memory for dAlpha/dt computation
  riskScore?: number;  // State memory for dR/dt computation
  sustainabilityScore?: number;
  exitPressure?: number;
  momentumScore?: number;
}

export interface IRiskBreakdown {
  bundledSupply?: number;
  fakeLiquidity?: number;
  creatorConcentration?: number;
  recycledDeployer?: number;
  washTrading?: number;
  sniperOnlyActivity?: number;
  fakeMomentum?: number;
  instantDumps?: number;
  suspiciousHolderDist?: number;
  sameFundingWallets?: number;
  /** Herfindahl-Hirschman Index of buyer volume concentration (0=perfectly distributed, 1=one wallet) */
  buyerHHI?: number;
  /** Number of sell trades executed by the token creator wallet */
  creatorSells?: number;
}

export interface IRejectionDetails {
  stage: 'candidate_to_promising' | 'promising_to_high_conviction' | 'high_conviction_alert' | 'early_alpha_alert';
  primaryReason: string;
  value: number;
  threshold: number;
  deficit: number;
  timestamp: Date;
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
  status: 'new' | 'candidate' | 'promising' | 'high_conviction_candidate' | 'watching' | 'graduated' | 'dead' | 'dead_early' | 'rugged';
  source: 'pumpportal' | 'pumpdev' | 'manual' | 'meteora' | 'raydium' | 'orca';
  totalSupply?: number;
  fdv?: number;
  metrics: ITokenMetric[];
  firstSeenAt: Date;
  lastUpdatedAt: Date;
  graduatedAt?: Date;

  // ── V3: Risk breakdown for explainability and hard gating ──────────────────
  riskBreakdown?: {
    bundledSupply?: number;
    fakeLiquidity?: number;
    creatorConcentration?: number;
    recycledDeployer?: number;
    washTrading?: number;
    sniperOnlyActivity?: number;
    fakeMomentum?: number;
    instantDumps?: number;
    suspiciousHolderDist?: number;
    sameFundingWallets?: number;
    buyerHHI?: number;
    creatorSells?: number;
  };
  /** Reason a token was hard-blocked at Capa 0 gating */
  blockReason?: 'RECYCLED_DEPLOYER' | 'FAKE_LIQUIDITY' | 'BUNDLED_SUPPLY';
  /** Severity scalar (0–1) of the block — always 1.0 for hard blocks */
  blockSeverity?: number;
  /** Full market state snapshot at time of block for forensic analysis / ML */
  blockSnapshot?: Record<string, unknown>;

  // ── V3: First-order temporal memory — enables slow-rug / acceleration detection
  /** dR/dt: relative risk velocity ((ΔR / (R_prev + 1)) / Δt_sec) */
  riskVelocity?: number;
  /** dAlpha/dt: relative alpha velocity ((ΔAlpha / (Alpha_prev + 1)) / Δt_sec) */
  alphaVelocity?: number;

  // ── V3.6.2: Regime Classification Metrics
  regimeConfidence?: number; // R (0.0 - 1.0)
  marketScore?: number;      // S_market (0 - 100)
  sniperScore?: number;      // S_sniper (0 - 100)
  lastProcessedSignature?: string;
  screeningCycles?: number;
  momentumScore?: number;
  confidenceScore?: number;
  sustainabilityScore?: number;
  exitPressure?: number;
  timeToPeak?: number;
  decayRate?: number;

  // ── V6.0: 3-Layer Architecture scores ──────────────────────────────────────
  /** Capa 1 output: raw market energy score ∈ [0,1] */
  layer1MomentumScore?: number;
  /** Capa 2 output: structural risk penalty ∈ [0,1] */
  layer2RiskScore?: number;
  /** Capa 3 output: final conviction score pre-throttle ∈ [0,1] */
  layer3FinalScore?: number;

  // ── V6.0 Phase 2: Quality & Growth Metrics
  netHolderGrowth5m?: number;
  netHolderGrowth15m?: number;
  netHolderGrowth30m?: number;
  organicGrowth?: number;
  retentionRatio?: number;
  sellPressure?: number;
  earlyChurn?: number;
  devBehaviorScore?: number;
  devTrustScore?: number;
  clusterTrustScore?: number;

  // ── Bonding Curve Snapshots (from Solana Tracker API) ─────────────────────
  /** Time-series of bonding curve progress captured periodically. Enables backtesting. */
  bondingCurveSnapshots?: Array<{
    timestamp: Date;
    curveProgress: number;   // 0-100 percentage
    marketCap: number;
    liquidity: number;
    holders: number;
    graduated: boolean;
  }>;
  /** Last time bonding curve snapshots were fetched */
  lastCurveSnapshotAt?: Date;

  // ── Latency tracking & Canonical tagging
  firstSeenPumpPortal?: Date;
  firstSeenPumpDev?: Date;
  latencyDeltaMs?: number;
  isCanonical?: boolean;
  lastRejection?: IRejectionDetails;
}

const TokenMetricSchema = new Schema<ITokenMetric>({
  timestamp: { type: Date, default: Date.now },
  marketcap: { type: Number, required: true },
  liquidity: { type: Number, required: true },
  holders: { type: Number, required: true },
  buyCount: { type: Number, default: 0 },
  sellCount: { type: Number, default: 0 },
  volume: { type: Number, default: 0 },
  alphaScore: { type: Number },
  riskScore: { type: Number },
  sustainabilityScore: { type: Number },
  exitPressure: { type: Number },
  momentumScore: { type: Number },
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
  status: { type: String, enum: ['new', 'candidate', 'promising', 'high_conviction_candidate', 'watching', 'graduated', 'dead', 'dead_early', 'rugged'], default: 'candidate', index: true },
  source: { type: String, enum: ['pumpportal', 'pumpdev', 'manual', 'meteora', 'raydium', 'orca'], default: 'pumpportal' },
  totalSupply: { type: Number },
  fdv: { type: Number },
  metrics: { type: [TokenMetricSchema], default: [] },
  firstSeenAt: { type: Date, default: Date.now, index: true },
  lastUpdatedAt: { type: Date, default: Date.now },
  graduatedAt: { type: Date },
  lastProcessedSignature: { type: String },
  screeningCycles: { type: Number, default: 0 },
  momentumScore: { type: Number, default: 0 },
  confidenceScore: { type: Number, default: 0 },

  // V3 fields
  riskBreakdown: {
    bundledSupply: { type: Number },
    fakeLiquidity: { type: Number },
    creatorConcentration: { type: Number },
    recycledDeployer: { type: Number },
    washTrading: { type: Number },
    sniperOnlyActivity: { type: Number },
    fakeMomentum: { type: Number },
    instantDumps: { type: Number },
    suspiciousHolderDist: { type: Number },
    sameFundingWallets: { type: Number },
    buyerHHI: { type: Number },
    creatorSells: { type: Number },
  },
  blockReason: { type: String, enum: ['RECYCLED_DEPLOYER', 'FAKE_LIQUIDITY', 'BUNDLED_SUPPLY'] },
  blockSeverity: { type: Number },
  blockSnapshot: { type: Schema.Types.Mixed },
  // V3: First-order state memory
  riskVelocity: { type: Number, default: 0 },
  alphaVelocity: { type: Number, default: 0 },
  // V3.6.2: Regime Classification Metrics
  regimeConfidence: { type: Number, default: 0 },
  marketScore: { type: Number, default: 0 },
  sniperScore: { type: Number, default: 0 },
  sustainabilityScore: { type: Number, default: 0 },
  exitPressure: { type: Number, default: 0 },
  timeToPeak: { type: Number, default: 0 },
  decayRate: { type: Number, default: 0 },
  // V6.0: 3-layer architecture
  layer1MomentumScore: { type: Number, default: 0 },
  layer2RiskScore: { type: Number, default: 0 },
  layer3FinalScore: { type: Number, default: 0 },

  // V6.0 Phase 2: Quality & Growth Metrics
  netHolderGrowth5m: { type: Number, default: 0 },
  netHolderGrowth15m: { type: Number, default: 0 },
  netHolderGrowth30m: { type: Number, default: 0 },
  organicGrowth: { type: Number, default: 0 },
  retentionRatio: { type: Number, default: 0 },
  sellPressure: { type: Number, default: 0 },
  earlyChurn: { type: Number, default: 0 },
  devBehaviorScore: { type: Number, default: 0 },
  devTrustScore: { type: Number, default: 0 },
  clusterTrustScore: { type: Number, default: 0 },

  // ── Bonding Curve Snapshots ────────────────────────────────────────────────
  bondingCurveSnapshots: [{
    timestamp: { type: Date, default: Date.now },
    curveProgress: { type: Number },
    marketCap: { type: Number },
    liquidity: { type: Number },
    holders: { type: Number },
    graduated: { type: Boolean },
  }],
  lastCurveSnapshotAt: { type: Date },

  // Latency tracking & Canonical tagging
  firstSeenPumpPortal: { type: Date },
  firstSeenPumpDev: { type: Date },
  latencyDeltaMs: { type: Number },
  isCanonical: { type: Boolean, default: false },
  lastRejection: {
    stage: { type: String, enum: ['candidate_to_promising', 'promising_to_high_conviction', 'high_conviction_alert', 'early_alpha_alert'] },
    primaryReason: { type: String },
    value: { type: Number },
    threshold: { type: Number },
    deficit: { type: Number },
    timestamp: { type: Date }
  }
});

// TTL index to automatically purge dead or rugged tokens after 7 days
// mongoose allows creating TTL index by setting expires on a date field
TokenSchema.index({ status: 1, firstSeenAt: -1 });

// Indexes for Top Movers menu
TokenSchema.index({ buyVelocity: -1, momentum: -1 });
TokenSchema.index({ status: 1, marketcap: -1 });

// Covered index for alpha distribution query
TokenSchema.index({ firstSeenAt: 1, alphaScore: 1 });

// Index for heartbeat metric query (tokens analyzed / updated in the last 15m)
TokenSchema.index({ lastUpdatedAt: -1 });

export default mongoose.model<IToken>('Token', TokenSchema);
