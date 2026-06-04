import mongoose, { Schema, Document } from 'mongoose';

export interface IAlert extends Document {
  tokenMint: string;
  alertType: 'radar' | 'early_alpha' | 'momentum_surge' | 'smart_money_entry' | 'migration' | 'risk_warning' | 'high_conviction';
  scoreSnapshot: {
    alphaScore: number;
    riskScore: number;
    momentumScore?: number;
    buyVelocity: number;
    smartMoneyCount: number;
    regimeConfidence?: number;
    marketScore?: number;
    sniperScore?: number;
  };
  priceAtAlert?: number;
  marketcapAtAlert?: number;
  roiSnapshots?: {
    roi1h?: number;
    roi6h?: number;
    roi24h?: number;
  };
  peakRoi?: number;
  actualRoi?: number;
  expectedMoveCaptureRatio?: number;
  exitRoi?: number;
  efficiencyGain?: number;
  ttpEstimated?: number;
  ttpObserved?: number;
  ttpError?: number;
  telegramSent: boolean;
  telegramMessageId?: number;
  createdAt: Date;
}

const AlertSchema = new Schema<IAlert>({
  tokenMint: { type: String, required: true, index: true },
  alertType: {
    type: String,
    enum: ['radar', 'early_alpha', 'momentum_surge', 'smart_money_entry', 'migration', 'risk_warning', 'high_conviction'],
    required: true
  },
  scoreSnapshot: {
    alphaScore: { type: Number, required: true },
    riskScore: { type: Number, required: true },
    momentumScore: { type: Number, default: 0 },
    buyVelocity: { type: Number, required: true },
    smartMoneyCount: { type: Number, default: 0 },
    regimeConfidence: { type: Number, default: 0 },
    marketScore: { type: Number, default: 0 },
    sniperScore: { type: Number, default: 0 }
  },
  priceAtAlert: { type: Number },
  marketcapAtAlert: { type: Number },
  roiSnapshots: {
    roi1h: { type: Number },
    roi6h: { type: Number },
    roi24h: { type: Number }
  },
  peakRoi: { type: Number },
  actualRoi: { type: Number },
  expectedMoveCaptureRatio: { type: Number },
  exitRoi: { type: Number },
  efficiencyGain: { type: Number },
  ttpEstimated: { type: Number },
  ttpObserved: { type: Number },
  ttpError: { type: Number },
  telegramSent: { type: Boolean, default: false },
  telegramMessageId: { type: Number },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 } // Keep for 30 days to allow long-term tracking
});

// V3: Compound index for efficient regime-market queries (p_hat calculation)
AlertSchema.index({ createdAt: -1, 'roiSnapshots.roi1h': 1 });

export default mongoose.model<IAlert>('Alert', AlertSchema);
