import mongoose, { Schema, Document } from 'mongoose';

export interface IFeatureSnapshot extends Document {
  mint: string;
  alertId?: mongoose.Types.ObjectId;
  timestamp: Date;
  roi1h?: number;
  roi6h?: number;
  roi24h?: number;
  finalScore: number;
  alertType: string;
  features: {
    momentumScore: number;
    qualityScore: number;
    sustainabilityScore: number;
    retention: number;
    sellPressure: number;
    churn: number;
    organicGrowth: number;
    devScore: number;
    smartMoneyCount: number;
    devTrustScore: number;
    clusterTrustScore: number;
    // Momentum V2 embedding features
    velocity_30s_pct?: number;
    velocity_50swaps_pct?: number;
    acceleration_30s_pct?: number;
    sell_acceleration_30s?: number;
    ewma_10?: number;
    ewma_30?: number;
    ewma_60?: number;
    ewma_120?: number;
    shannon_entropy?: number;
    hhi_holdings?: number;
    ofi_30s_pct?: number;
    ofi_100swaps_pct?: number;
    avg_holder_bayesian_score?: number;
    median_holder_survival_days?: number;
    smart_money_ratio?: number;
  };
}

const FeatureSnapshotSchema = new Schema<IFeatureSnapshot>({
  mint: { type: String, required: true, index: true },
  alertId: { type: Schema.Types.ObjectId, index: true },
  timestamp: { type: Date, default: Date.now, index: true },
  roi1h: { type: Number },
  roi6h: { type: Number },
  roi24h: { type: Number },
  finalScore: { type: Number, required: true },
  alertType: { type: String, required: true },
  features: {
    momentumScore: { type: Number, required: true },
    qualityScore: { type: Number, required: true },
    sustainabilityScore: { type: Number, required: true },
    retention: { type: Number, required: true },
    sellPressure: { type: Number, required: true },
    churn: { type: Number, required: true },
    organicGrowth: { type: Number, required: true },
    devScore: { type: Number, required: true },
    smartMoneyCount: { type: Number, required: true },
    devTrustScore: { type: Number, default: 0 },
    clusterTrustScore: { type: Number, default: 0 },
    // Momentum V2 embedding schema definitions (optional)
    velocity_30s_pct: { type: Number },
    velocity_50swaps_pct: { type: Number },
    acceleration_30s_pct: { type: Number },
    sell_acceleration_30s: { type: Number },
    ewma_10: { type: Number },
    ewma_30: { type: Number },
    ewma_60: { type: Number },
    ewma_120: { type: Number },
    shannon_entropy: { type: Number },
    hhi_holdings: { type: Number },
    ofi_30s_pct: { type: Number },
    ofi_100swaps_pct: { type: Number },
    avg_holder_bayesian_score: { type: Number },
    median_holder_survival_days: { type: Number },
    smart_money_ratio: { type: Number }
  }
});

export default mongoose.model<IFeatureSnapshot>('FeatureSnapshot', FeatureSnapshotSchema);
