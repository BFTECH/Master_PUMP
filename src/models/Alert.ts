import mongoose, { Schema, Document } from 'mongoose';

export interface IAlert extends Document {
  tokenMint: string;
  alertType: 'early_alpha' | 'momentum_surge' | 'smart_money_entry' | 'migration' | 'risk_warning';
  scoreSnapshot: {
    alphaScore: number;
    riskScore: number;
    buyVelocity: number;
    smartMoneyCount: number;
  };
  telegramSent: boolean;
  telegramMessageId?: number;
  createdAt: Date;
}

const AlertSchema = new Schema<IAlert>({
  tokenMint: { type: String, required: true, index: true },
  alertType: {
    type: String,
    enum: ['early_alpha', 'momentum_surge', 'smart_money_entry', 'migration', 'risk_warning'],
    required: true
  },
  scoreSnapshot: {
    alphaScore: { type: Number, required: true },
    riskScore: { type: Number, required: true },
    buyVelocity: { type: Number, required: true },
    smartMoneyCount: { type: Number, default: 0 }
  },
  telegramSent: { type: Boolean, default: false },
  telegramMessageId: { type: Number },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 } // 7 days TTL
});

export default mongoose.model<IAlert>('Alert', AlertSchema);
