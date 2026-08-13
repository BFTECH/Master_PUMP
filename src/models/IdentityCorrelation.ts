import mongoose, { Schema, Document } from 'mongoose';

export interface IEvidenceVector {
  tokenMatch: boolean;
  timeProximity: number; // ms difference
  solAmountMatch: boolean;
  tokenAmountMatch: boolean;
  poolMatch: boolean;
  transactionStructureValid: boolean;
  signerMatch: boolean;
  confidenceScore: number; // computed from above
}

export interface ICorrelationCandidate {
  wallet: string;
  matchedTradeEvents: string[]; // array of FomoTradeEvent IDs
  evidences: IEvidenceVector[];
  aggregateConfidence: number; // 0.0 to 1.0
  firstMatchAt: Date;
  lastMatchAt: Date;
}

export interface IIdentityCorrelation extends Document {
  fomoHandle: string;
  status: 'UNKNOWN' | 'CANDIDATE' | 'CORRELATED' | 'VERIFIED' | 'CONFLICT';
  candidates: ICorrelationCandidate[];
  verifiedWallet: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const EvidenceVectorSchema = new Schema<IEvidenceVector>({
  tokenMatch: { type: Boolean, required: true },
  timeProximity: { type: Number, required: true },
  solAmountMatch: { type: Boolean, required: true },
  tokenAmountMatch: { type: Boolean, required: true },
  poolMatch: { type: Boolean, required: true },
  transactionStructureValid: { type: Boolean, required: true },
  signerMatch: { type: Boolean, required: true },
  confidenceScore: { type: Number, required: true },
}, { _id: false });

const CorrelationCandidateSchema = new Schema<ICorrelationCandidate>({
  wallet: { type: String, required: true },
  matchedTradeEvents: [{ type: String }],
  evidences: [EvidenceVectorSchema],
  aggregateConfidence: { type: Number, required: true },
  firstMatchAt: { type: Date, required: true },
  lastMatchAt: { type: Date, required: true }
});

const IdentityCorrelationSchema = new Schema<IIdentityCorrelation>({
  fomoHandle: { type: String, required: true, unique: true },
  status: { 
    type: String, 
    enum: ['UNKNOWN', 'CANDIDATE', 'CORRELATED', 'VERIFIED', 'CONFLICT'], 
    default: 'UNKNOWN' 
  },
  candidates: [CorrelationCandidateSchema],
  verifiedWallet: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

IdentityCorrelationSchema.pre('save', function(next) {
  this.updatedAt = new Date();
  next();
});

export default mongoose.model<IIdentityCorrelation>('IdentityCorrelation', IdentityCorrelationSchema);
