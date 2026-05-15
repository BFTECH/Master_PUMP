import mongoose, { Schema, Document } from 'mongoose';

export interface IWallet extends Document {
  address: string;
  privateKey: string;
  type: 'master' | 'sub';
  label?: string;
  createdAt: Date;
}

const WalletSchema: Schema = new Schema({
  address: { type: String, required: true, unique: true },
  privateKey: { type: String, required: true },
  type: { type: String, enum: ['master', 'sub'], default: 'sub' },
  label: { type: String },
  createdAt: { type: Date, default: Date.now },
});

export default mongoose.model<IWallet>('Wallet', WalletSchema);
