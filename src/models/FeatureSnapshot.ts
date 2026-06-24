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
    clusterTrustScore: { type: Number, default: 0 }
  }
});

export default mongoose.model<IFeatureSnapshot>('FeatureSnapshot', FeatureSnapshotSchema);
