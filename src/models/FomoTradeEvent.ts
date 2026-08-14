import mongoose, { Schema, Document } from 'mongoose';

export interface IFomoTradeEvent extends Document {
  fomoId: string; // The UUID from Fomo 'id' field
  fomoHandle: string; // The identity handle (e.g. missoralways)
  displayWallet: string; // The fake wallet fomo associates with this trade
  
  // Blockchain Data
  inTokenAddress: string;
  inAmount: number; // Lamports exact
  inHumanAmount: number;
  outTokenAddress: string;
  outAmount: number; // Lamports exact
  outHumanAmount: number;
  
  provider: string; // e.g. DFLOW, RELAY
  createdAt: Date; // Timestamp from Fomo (when trade happened)
  
  // Correlation tracking
  processed: boolean;
  correlationStatus: 'PENDING' | 'IGNORED' | 'UNMATCHED' | 'TRADE_MATCHED' | 'RESOLVED' | 'NO_CANDIDATES' | 'CANDIDATE_FOUND' | 'CONFLICT';

  // ── V2 attribution evidence (populated by the composite matcher) ──────────
  matchedSignature?: string;   // Solana tx signature selected by the composite matcher
  matchedPool?: string;        // GeckoTerminal pool selected
  matchScore?: number;         // composite match score 0..1
  direction?: 'BUY' | 'SELL' | 'UNKNOWN'; // resolved swap direction
}

const FomoTradeEventSchema = new Schema<IFomoTradeEvent>({
  fomoId: { type: String, required: true, unique: true },
  fomoHandle: { type: String, required: true },
  displayWallet: { type: String, required: true },
  
  inTokenAddress: { type: String, required: true },
  inAmount: { type: Number, required: true },
  inHumanAmount: { type: Number, required: true },
  outTokenAddress: { type: String, required: true },
  outAmount: { type: Number, required: true },
  outHumanAmount: { type: Number, required: true },
  
  provider: { type: String },
  createdAt: { type: Date, required: true },
  
  processed: { type: Boolean, default: false },
  correlationStatus: { 
    type: String, 
    enum: ['PENDING', 'IGNORED', 'UNMATCHED', 'TRADE_MATCHED', 'RESOLVED', 'NO_CANDIDATES', 'CANDIDATE_FOUND', 'CONFLICT'], 
    default: 'PENDING' 
  },

  matchedSignature: { type: String },
  matchedPool: { type: String },
  matchScore: { type: Number },
  direction: { type: String, enum: ['BUY', 'SELL', 'UNKNOWN'] }
});

// Indexes for fast lookup
FomoTradeEventSchema.index({ fomoHandle: 1, createdAt: -1 });
FomoTradeEventSchema.index({ processed: 1 });

export default mongoose.model<IFomoTradeEvent>('FomoTradeEvent', FomoTradeEventSchema);
