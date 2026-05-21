import mongoose, { Schema, Document } from 'mongoose';

export type AllocationStatus = 'pending' | 'success' | 'failed' | 'skipped';

export interface IDistributedEntryAllocation extends Document {
  sessionId: mongoose.Types.ObjectId;
  walletAddress: string;
  amountSol: number;
  status: AllocationStatus;
  txSignature?: string;
  amountTokenBought?: number;
  priceImpactPct?: number;
  retryCount: number;
  error?: string;
  createdAt: Date;
  updatedAt: Date;
}

const DistributedEntryAllocationSchema: Schema = new Schema(
  {
    sessionId:          { type: Schema.Types.ObjectId, ref: 'DistributedEntrySession', required: true, index: true },
    walletAddress:      { type: String, required: true },
    amountSol:          { type: Number, required: true },
    status:             { type: String, enum: ['pending', 'success', 'failed', 'skipped'], default: 'pending' },
    txSignature:        { type: String },
    amountTokenBought:  { type: Number, default: 0 },
    priceImpactPct:     { type: Number },
    retryCount:         { type: Number, default: 0 },
    error:              { type: String },
  },
  { timestamps: true }
);

export default mongoose.model<IDistributedEntryAllocation>(
  'DistributedEntryAllocation',
  DistributedEntryAllocationSchema
);
