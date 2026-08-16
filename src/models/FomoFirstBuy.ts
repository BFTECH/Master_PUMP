import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * FomoFirstBuy — one record per FIRST OBSERVED BUY of a (trader, token) pair.
 * =============================================================================
 * Implements the `FIRST_BUY_PER_TRADER_PER_TOKEN` rule: for a given
 * (canonicalHandle, tokenMint) combination only the FIRST observed BUY is a
 * signal event. Any later BUY of the same token by the same trader must be
 * ignored by the convergence pipeline (no extra buyer, no score change, no
 * re-triggered alert).
 *
 * IMPORTANT — "observed", not "actual":
 *   The signal source of truth is the FOMO swap FEED, not a recoverable
 *   on-chain transaction. The scraper/feed may miss a trader's true first buy
 *   (rate limits, forward failures, the trader's swap falling off the feed's
 *   recent window). `firstObservedBuyAt` is therefore the FIRST BUY WE SAW,
 *   which may be later than the trader's real first buy. We record the
 *   observation honestly rather than implying ground truth.
 *
 * The unique index on `key` ( = `${handle}:${tokenMint}` ) is the single
 * authoritative dedup point. `FomoFirstBuyFilter` keeps an in-memory set as a
 * fast path, but an `insertOne` that hits E11000 (duplicate key) is what makes
 * the rule survive a PM2 restart without any startup rebuild.
 *
 * This is deliberately a DIFFERENT concern from:
 *   - FomoBuyRecord   → full observability ledger (records EVERY buy, repeats
 *                       included, keyed by unique `signature`).
 *   - FomoSignalRoi   → token-level ROI (keyed by mint, not trader).
 *
 * The first-buy record is small and auditable: who, which token, when first
 * observed, and which event originated it.
 */
export interface IFomoFirstBuy extends Document {
  key: string;               // `${handle}:${tokenMint}` — the dedup identity
  handle: string;            // canonical handle (lowercase, @-stripped)
  tokenMint: string;         // Solana mint address
  firstObservedBuyAt: Date;  // when the FIRST buy was OBSERVED (not the actual on-chain buy)
  eventId?: string;          // originating event (synthetic `feed:{fomoId}` or tx sig)
  createdAt: Date;
}

const FomoFirstBuySchema = new Schema<IFomoFirstBuy>({
  key: { type: String, required: true },
  handle: { type: String, required: true },
  tokenMint: { type: String, required: true },
  firstObservedBuyAt: { type: Date, required: true },
  eventId: { type: String },
  createdAt: { type: Date, default: Date.now },
});

// ── Indexes ────────────────────────────────────────────────────────────────

// Invariant: one first buy per (handle, token). The unique index makes the
// FIRST_BUY registration atomic and race-safe (concurrent duplicates collapse
// to a single first buy via E11000).
FomoFirstBuySchema.index(
  { key: 1 },
  { unique: true, name: 'idx_firstbuy_key_unique' }
);

// Analytics: "first buys per trader" and "first buys per token" (time-ordered).
FomoFirstBuySchema.index({ handle: 1, firstObservedBuyAt: -1 });
FomoFirstBuySchema.index({ tokenMint: 1, firstObservedBuyAt: -1 });

const FomoFirstBuy: Model<IFomoFirstBuy> =
  (mongoose.models.FomoFirstBuy as Model<IFomoFirstBuy>) ||
  mongoose.model<IFomoFirstBuy>('FomoFirstBuy', FomoFirstBuySchema);

export default FomoFirstBuy;
