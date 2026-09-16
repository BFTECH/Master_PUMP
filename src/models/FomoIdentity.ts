import mongoose, { Schema, Document, Model } from 'mongoose';

export type FomoTier = 'TOP_10' | 'TOP_50' | 'VERIFIED' | 'SMART_MONEY' | 'DISCOVERED';

export interface IFomoIdentity extends Document {
  // ── Core identity (compound unique: handle + wallet) ─────────────────────
  wallet: string;          // Solana address
  handle: string;          // fomo.family username (case-insensitive, @ stripped)

  // ── Profile (from FomoScan API) ──────────────────────────────────────────
  displayName?: string;
  avatar?: string;
  coverPhoto?: string;
  bio?: string;
  twitter?: string;
  fomoCreatedAt?: string;

  // ── Social metrics ───────────────────────────────────────────────────────
  followers?: number;
  following?: number;
  flags?: {
    isReferred?: boolean;
  };

  // ── Wallets (verified by FomoScan) ───────────────────────────────────────
  evmWallet?: string;      // EVM wallet (0x…)

  // FOMO's own user id for this handle (responseObject.id). It is the ONLY
  // baseline that tells "the same person changed wallet" (mismo id, otra
  // address) from "the handle was recycled by someone else" (id distinto).
  // Without it, a handle↔wallet mismatch is indistinguishable from a name
  // collision, which is why the conservative resolver could only refuse. See
  // src/engines/fomo/IdentityRotationPolicy.ts.
  fomoUserId?: string;

  // ── State ────────────────────────────────────────────────────────────────
  verified: boolean;       // true = FomoScan confirmed
  isActive: boolean;       // true = this is THE active wallet for this handle
  tiers: FomoTier[];       // computed: TOP_10, TOP_50, VERIFIED, SMART_MONEY, DISCOVERED
  source: 'fomoscan' | 'manual'; // how this identity was discovered
  verificationSource: 'fomoscan_extension' | 'fomoscan_api' | 'manual' | 'unknown'; // who verified the handle↔wallet link

  // ── Temporal history ─────────────────────────────────────────────────────
  firstSeenAt: Date;       // when this handle↔wallet relationship was first observed
  lastVerifiedAt?: Date;   // when FomoScan last confirmed this relationship
  deactivatedAt?: Date;    // when isActive was set to false
  previousWallets: string[];  // wallets this handle was previously linked to
  previousHandles: string[];  // handles this wallet was previously linked to

  // ── FomoScan metadata ────────────────────────────────────────────────────
  asOf?: Date;             // freshness timestamp from FomoScan meta
  requestId?: string;      // last FomoScan request ID for traceability

  // ── System timestamps ────────────────────────────────────────────────────
  discoveredAt: Date;      // when WE first created this record
  lastUpdated: Date;       // last time any field was updated
}

export interface IFomoIdentityModel extends Model<IFomoIdentity> {
  setActiveWallet(handle: string, wallet: string): Promise<IFomoIdentity>;
  deactivateWallet(wallet: string): Promise<void>;
}

const FomoIdentitySchema = new Schema<IFomoIdentity, IFomoIdentityModel>({
  wallet: { type: String, required: true, index: true },
  handle: { type: String, required: true, index: true },

  displayName: { type: String },
  avatar: { type: String },
  coverPhoto: { type: String },
  bio: { type: String },
  twitter: { type: String },
  fomoCreatedAt: { type: String },

  followers: { type: Number, default: 0 },
  following: { type: Number, default: 0 },
  flags: {
    isReferred: { type: Boolean }
  },

  evmWallet: { type: String },
  fomoUserId: { type: String },

  verified: { type: Boolean, default: false, index: true },
  isActive: { type: Boolean, default: false, index: true },
  tiers: [{ type: String, enum: ['TOP_10', 'TOP_50', 'VERIFIED', 'SMART_MONEY', 'DISCOVERED'] }],
  source: { type: String, enum: ['fomoscan', 'manual'], default: 'fomoscan' },
  verificationSource: { type: String, enum: ['fomoscan_extension', 'fomoscan_api', 'manual', 'unknown'], default: 'unknown', index: true },

  firstSeenAt: { type: Date, default: Date.now },
  lastVerifiedAt: { type: Date },
  deactivatedAt: { type: Date },
  previousWallets: [{ type: String }],
  previousHandles: [{ type: String }],

  asOf: { type: Date },
  requestId: { type: String },

  discoveredAt: { type: Date, default: Date.now },
  lastUpdated: { type: Date, default: Date.now },
});

// ─── Indexes ────────────────────────────────────────────────────────────────

// Invariant 1: unique(handle, wallet) — prevents duplicate historical relationships
FomoIdentitySchema.index(
  { handle: 1, wallet: 1 },
  { unique: true, name: 'idx_handle_wallet_unique' }
);

// Invariant 2: only ONE active wallet per handle
// MongoDB partial unique index: where isActive=true, handle must be unique
FomoIdentitySchema.index(
  { handle: 1 },
  {
    unique: true,
    partialFilterExpression: { isActive: true },
    name: 'idx_handle_active_unique'
  }
);

// Efficient lookup: find all handles for a wallet
FomoIdentitySchema.index(
  { wallet: 1, isActive: 1 },
  { name: 'idx_wallet_active' }
);

// Efficient lookup: find active verified identities for monitor
FomoIdentitySchema.index(
  { verified: 1, isActive: 1 },
  { name: 'idx_verified_active' }
);

// ─── Static methods ─────────────────────────────────────────────────────────

/**
 * Sets the active wallet for a handle. Deactivates any previously active
 * wallet for the same handle, preserving history.
 */
FomoIdentitySchema.statics.setActiveWallet = async function (
  handle: string,
  wallet: string
): Promise<IFomoIdentity> {
  const normalizedHandle = handle.toLowerCase().replace(/^@/, '');

  // 1. Deactivate any currently active wallet for this handle
  const previousActive = await this.findOneAndUpdate(
    { handle: normalizedHandle, isActive: true, wallet: { $ne: wallet } },
    {
      $set: {
        isActive: false,
        deactivatedAt: new Date(),
        lastUpdated: new Date()
      }
    },
    { new: true }
  );

  // 2. Upsert the new active relationship
  const identity = await this.findOneAndUpdate(
    { handle: normalizedHandle, wallet },
    {
      $set: {
        isActive: true,
        verified: true,
        lastVerifiedAt: new Date(),
        lastUpdated: new Date(),
      },
      $setOnInsert: {
        handle: normalizedHandle,
        wallet,
        source: 'manual',
        firstSeenAt: new Date(),
        discoveredAt: new Date(),
        tiers: ['VERIFIED'],
        previousHandles: [],
        // When a previous active wallet exists we use $addToSet to seed
        // previousWallets with it. MongoDB rejects an update that targets the
        // SAME path from both $setOnInsert and a modifier like $addToSet
        // ("Updating the path 'previousWallets' would create a conflict"), so
        // we only initialize the array here when there is no previousActive.
        ...(previousActive ? {} : { previousWallets: [] }),
      },
      ...(previousActive ? { $addToSet: { previousWallets: previousActive.wallet } } : {}),
    },
    { upsert: true, new: true }
  );

  // 3. Clean up null entries in arrays
  if (identity.previousWallets) {
    identity.previousWallets = identity.previousWallets.filter(Boolean);
    await identity.save();
  }

  return identity;
};

/**
 * Recomputes the tiers array based on current state.
 * Called after any change that could affect tier assignment.
 */
FomoIdentitySchema.methods.recomputeTiers = function (fomoRank?: number) {
  const tiers: FomoTier[] = [];

  if (this.verified) {
    tiers.push('VERIFIED');
  }

  if (fomoRank !== undefined) {
    if (fomoRank <= 10) tiers.push('TOP_10');
    if (fomoRank <= 50) tiers.push('TOP_50');
  }

  // SMART_MONEY and DISCOVERED are set by FomoIdentitySyncService
  // based on SmartWallet reputation matching

  this.tiers = tiers;
};

// Re-export tier type
export type { FomoTier as FomoTierType };

const FomoIdentity: IFomoIdentityModel = mongoose.models.FomoIdentity as IFomoIdentityModel
  || mongoose.model<IFomoIdentity, IFomoIdentityModel>('FomoIdentity', FomoIdentitySchema);

export default FomoIdentity;
