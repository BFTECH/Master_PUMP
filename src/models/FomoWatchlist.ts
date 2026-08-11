import mongoose, { Schema, Document } from 'mongoose';

export type WatchlistEntryType = 'handle' | 'wallet';
export type IdentityStatus = 'unresolved' | 'resolved' | 'invalid' | 'disabled';

export interface IFomoWatchlist extends Document {
  source: 'fomo';                       // always "fomo" — strict, no other source allowed

  type: WatchlistEntryType;             // what the user originally provided
  handle?: string;                      // normalized FOMO handle (without @)
  wallet?: string;                      // Solana wallet address

  label?: string;                       // optional user-provided label/notes
  identityStatus: IdentityStatus;       // resolution state

  enabled: boolean;                     // soft delete / deactivation

  addedBy: string;                      // Telegram user ID or username who added it
  updatedBy?: string;                   // last modifier

  lastVerifiedAt?: Date;                // when the wallet was last confirmed
  lastSeenAt?: Date;                    // when FomoScan last saw this identity

  metadata?: {
    fomoProfileUrl?: string;            // e.g. https://fomo.family/profile/trader123
    notes?: string;                     // admin notes
  };

  createdAt: Date;
  updatedAt: Date;
}

const FomoWatchlistSchema = new Schema<IFomoWatchlist>({
  source: {
    type: String,
    enum: ['fomo'],
    required: true,
    default: 'fomo',
  },

  type: {
    type: String,
    enum: ['handle', 'wallet'],
    required: true,
  },

  handle: {
    type: String,
    lowercase: true,
    trim: true,
    sparse: true,
    index: true,
  },

  wallet: {
    type: String,
    trim: true,
    sparse: true,
    index: true,
    validate: {
      validator: (v: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v),
      message: 'Invalid Solana wallet address format',
    },
  },

  label: { type: String, trim: true },

  identityStatus: {
    type: String,
    enum: ['unresolved', 'resolved', 'invalid', 'disabled'],
    default: 'unresolved',
    index: true,
  },

  enabled: { type: Boolean, default: true, index: true },

  addedBy: { type: String, required: true },
  updatedBy: { type: String },

  lastVerifiedAt: { type: Date },
  lastSeenAt: { type: Date },

  metadata: {
    fomoProfileUrl: { type: String },
    notes: { type: String },
  },
}, {
  timestamps: true,
});

// ─── Indexes ────────────────────────────────────────────────────────────────

// One handle can only appear once in the watchlist
FomoWatchlistSchema.index(
  { handle: 1 },
  { unique: true, sparse: true, name: 'idx_handle_unique' }
);

// One wallet can only appear once in the watchlist
FomoWatchlistSchema.index(
  { wallet: 1 },
  { unique: true, sparse: true, name: 'idx_wallet_unique' }
);

// Query by source + enabled for fast active list
FomoWatchlistSchema.index(
  { source: 1, enabled: 1 },
  { name: 'idx_source_enabled' }
);

// Query by source + wallet for reverse lookup
FomoWatchlistSchema.index(
  { source: 1, wallet: 1 },
  { name: 'idx_source_wallet' }
);

// Query by source + handle
FomoWatchlistSchema.index(
  { source: 1, handle: 1 },
  { name: 'idx_source_handle' }
);

// ─── Instance Methods ───────────────────────────────────────────────────────

/** Normalize a handle by removing @ and lowercasing */
FomoWatchlistSchema.statics.normalizeHandle = function (raw: string): string {
  return raw.replace(/^@+/, '').trim().toLowerCase();
};

/** Check if a string looks like a Solana wallet address */
FomoWatchlistSchema.statics.isValidWallet = function (raw: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw.trim());
};

export interface IFomoWatchlistModel extends mongoose.Model<IFomoWatchlist> {
  normalizeHandle(raw: string): string;
  isValidWallet(raw: string): boolean;
}

const FomoWatchlist = mongoose.models.FomoWatchlist as IFomoWatchlistModel
  || mongoose.model<IFomoWatchlist, IFomoWatchlistModel>('FomoWatchlist', FomoWatchlistSchema);

export default FomoWatchlist;
