import mongoose, { Schema, Document } from 'mongoose';

export type DistributionProfile = 'uniform' | 'exponential' | 'random';
export type SessionStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface IDistributedEntrySession extends Document {
  tokenAddress: string;
  totalBudgetSol: number;
  maxWallets: number;
  distributionProfile: DistributionProfile;
  status: SessionStatus;
  totalTxSent: number;
  totalTxSuccess: number;
  totalTxFailed: number;
  totalSolSpent: number;
  totalTokensBought: number;
  errorMessage?: string;
  dryRun: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const DistributedEntrySessionSchema: Schema = new Schema(
  {
    tokenAddress:        { type: String, required: true },
    totalBudgetSol:      { type: Number, required: true },
    maxWallets:          { type: Number, required: true },
    distributionProfile: { type: String, enum: ['uniform', 'exponential', 'random'], required: true },
    status:              { type: String, enum: ['running', 'completed', 'failed', 'cancelled'], default: 'running' },
    totalTxSent:         { type: Number, default: 0 },
    totalTxSuccess:      { type: Number, default: 0 },
    totalTxFailed:       { type: Number, default: 0 },
    totalSolSpent:       { type: Number, default: 0 },
    totalTokensBought:   { type: Number, default: 0 },
    errorMessage:        { type: String },
    dryRun:              { type: Boolean, default: false },
  },
  { timestamps: true }
);

export default mongoose.model<IDistributedEntrySession>(
  'DistributedEntrySession',
  DistributedEntrySessionSchema
);
