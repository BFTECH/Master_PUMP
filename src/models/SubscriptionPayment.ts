import mongoose, { Schema, Document } from 'mongoose';

export interface ISubscriptionPayment extends Document {
  txSignature: string;
  telegramId: number;

  paymentMethod: string; // 'USDC' | 'SOL'
  symbol: string;
  network: string;

  amount: number;
  amountUsd: number;

  payerAddress: string;
  treasuryWallet: string;

  verifiedAt: Date;
  subscriptionDays: number;
  tier?: 'PRO' | 'ELITE';

  createdAt: Date;
  updatedAt: Date;
}

const SubscriptionPaymentSchema = new Schema<ISubscriptionPayment>(
  {
    txSignature: { type: String, required: true, unique: true, index: true },
    telegramId: { type: Number, required: true, index: true },

    paymentMethod: { type: String, required: true },
    symbol: { type: String, required: true },
    network: { type: String, default: 'Solana' },

    amount: { type: Number, required: true },
    amountUsd: { type: Number, required: true },
    tier: { type: String, enum: ['PRO', 'ELITE'], default: 'PRO' },

    payerAddress: { type: String, default: '' },
    treasuryWallet: { type: String, required: true },

    verifiedAt: { type: Date, default: Date.now },
    subscriptionDays: { type: Number, default: 7 },
  },
  { timestamps: true }
);

export default mongoose.models.SubscriptionPayment ||
  mongoose.model<ISubscriptionPayment>('SubscriptionPayment', SubscriptionPaymentSchema);
