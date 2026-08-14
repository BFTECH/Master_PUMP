import mongoose, { Schema, Document } from 'mongoose';

export interface IEvidenceVector {
  // ── V2 explainable evidence (required) ───────────────────────────────────
  signature: string;       // distinct Solana tx signature
  token: string;           // token mint observed
  timestamp: Date;         // when the evidence was captured
  matchScore: number;      // composite GT match score 0..1
  walletScore: number;     // wallet candidate score 0..1
  confidenceScore: number; // matchScore * walletScore (bounded 0..1)

  // ── Legacy traceability fields (optional, kept for back-compat) ─────────
  tokenMatch?: boolean;
  timeProximity?: number;  // ms difference
  solAmountMatch?: boolean;
  tokenAmountMatch?: boolean;
  poolMatch?: boolean;
  transactionStructureValid?: boolean;
  signerMatch?: boolean;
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
  status: 'UNKNOWN' | 'CANDIDATE' | 'CORRELATED' | 'CORRELATED_HIGH_CONFIDENCE' | 'VERIFIED' | 'CONFLICT';
  candidates: ICorrelationCandidate[];
  verifiedWallet: string | null;

  // ── V2 ground-truth cross-check fields ───────────────────────────────────
  lastAttributedWallet?: string;   // current best on-chain candidate
  groundTruthWallet?: string;      // authoritative wallet (FomoIdentity)
  groundTruthSource?: string;      // 'fomoscan_extension' | 'fomoscan_api' | 'FOMO_BROWSER'
  groundTruthAsOf?: Date;          // when ground truth was observed
  previousStatus?: string;         // status before a migration (never destroy history)

  createdAt: Date;
  updatedAt: Date;
}

const EvidenceVectorSchema = new Schema<IEvidenceVector>({
  signature: { type: String, required: true },
  token: { type: String, required: true },
  timestamp: { type: Date, required: true },
  matchScore: { type: Number, required: true },
  walletScore: { type: Number, required: true },
  confidenceScore: { type: Number, required: true },
  tokenMatch: { type: Boolean },
  timeProximity: { type: Number },
  solAmountMatch: { type: Boolean },
  tokenAmountMatch: { type: Boolean },
  poolMatch: { type: Boolean },
  transactionStructureValid: { type: Boolean },
  signerMatch: { type: Boolean },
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
    enum: ['UNKNOWN', 'CANDIDATE', 'CORRELATED', 'CORRELATED_HIGH_CONFIDENCE', 'VERIFIED', 'CONFLICT'], 
    default: 'UNKNOWN' 
  },
  candidates: [CorrelationCandidateSchema],
  verifiedWallet: { type: String, default: null },
  lastAttributedWallet: { type: String },
  groundTruthWallet: { type: String },
  groundTruthSource: { type: String },
  groundTruthAsOf: { type: Date },
  previousStatus: { type: String },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

IdentityCorrelationSchema.pre('save', function(next) {
  this.updatedAt = new Date();
  next();
});

export default mongoose.model<IIdentityCorrelation>('IdentityCorrelation', IdentityCorrelationSchema);
