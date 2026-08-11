import mongoose, { Schema, Document } from 'mongoose';

export type RankingPeriod = '24h' | '7d' | '30d' | 'all';
export type RankingSource = 'fomo_leaderboard' | 'manual' | 'fomoscan';

export interface IFomoTraderRanking extends Document {
  handle: string;                    // fomo.family username
  period: RankingPeriod;             // ranking timeframe
  rank: number;                      // position #1, #2, …

  // FOMO-reported performance (from leaderboard)
  pnl?: number;
  roi?: number;
  winRate?: number;

  // Social context at time of observation
  followers?: number;

  // Resolved wallet (via FomoScan, populated after observation)
  solanaWallet?: string;
  verified: boolean;                 // true = FomoScan confirmed wallet mapping

  // Observation metadata
  observedAt: Date;                  // when WE observed this ranking entry
  source: RankingSource;
}

const FomoTraderRankingSchema = new Schema<IFomoTraderRanking>({
  handle: { type: String, required: true, index: true },
  period: { type: String, enum: ['24h', '7d', '30d', 'all'], required: true },
  rank: { type: Number, required: true },

  pnl: { type: Number },
  roi: { type: Number },
  winRate: { type: Number },

  followers: { type: Number },

  solanaWallet: { type: String },
  verified: { type: Boolean, default: false },

  observedAt: { type: Date, default: Date.now, index: true },
  source: { type: String, enum: ['fomo_leaderboard', 'manual', 'fomoscan'], required: true },
}, {
  timestamps: true,
});

// ─── Indexes ────────────────────────────────────────────────────────────────

// Snapshots are immutable: compound key prevents duplicate observations
FomoTraderRankingSchema.index(
  { handle: 1, period: 1, observedAt: 1 },
  { unique: true, name: 'idx_handle_period_observed' }
);

// Query latest ranking for a handle
FomoTraderRankingSchema.index(
  { handle: 1, period: 1, rank: 1 },
  { name: 'idx_handle_period_rank' }
);

// Query by wallet for reverse lookup
FomoTraderRankingSchema.index(
  { solanaWallet: 1 },
  { sparse: true, name: 'idx_wallet' }
);

export default mongoose.model<IFomoTraderRanking>('FomoTraderRanking', FomoTraderRankingSchema);
