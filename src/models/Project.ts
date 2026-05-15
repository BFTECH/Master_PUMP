import mongoose, { Schema, Document } from 'mongoose';

export interface IProject extends Document {
  tokenAddress?: string;
  masterWallet?: string; // Address of the master wallet
  name?: string;
  status: 'active' | 'paused' | 'stopped';
  updatedAt: Date;
}

const ProjectSchema: Schema = new Schema({
  tokenAddress: { type: String },
  masterWallet: { type: String },
  name: { type: String },
  status: { type: String, enum: ['active', 'paused', 'stopped'], default: 'active' },
  updatedAt: { type: Date, default: Date.now },
});

export default mongoose.model<IProject>('Project', ProjectSchema);
