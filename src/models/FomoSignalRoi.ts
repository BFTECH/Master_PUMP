import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * FomoSignalRoi — token-level ROI tracking for FOMO feed signals.
 * =============================================================================
 * The FOMO swap feed has no on-chain signature (trades execute via FOMO's
 * relay), so ROI can't be reconstructed from transactions. Instead we snapshot
 * the token's market cap when it is first signaled (pump.fun HTTP API) and then
 * periodically re-check the current market cap to compute ROI since signal.
 *
 * One document per token mint (not per buyer) — the ROI is a token property.
 */
export interface IRoiSample {
  t: number;    // observation time, epoch ms
  roi: number;  // % since signal
}

export interface IFomoSignalRoi extends Document {
  mint: string;
  symbol?: string;
  initialMarketCap: number;   // USD market cap at first signal
  latestMarketCap: number;    // most recent observed market cap
  latestRoi: number;          // % since signal (latest)
  maxRoi: number;             // % peak since signal
  firstSeenAt: Date;
  updatedAt: Date;
  /**
   * Timestamped ROI path. maxRoi and latestRoi alone cannot answer "did it hit
   * the take profit BEFORE the stop loss?" — that needs the ordered path. The
   * first entry is the signal itself (roi 0 at firstSeenAt). Bounded by the
   * tracker ($slice); see ExitRule.ts for the rule evaluated over it.
   */
  samples?: IRoiSample[];
}

const RoiSampleSchema = new Schema<IRoiSample>({
  t: { type: Number, required: true },
  roi: { type: Number, required: true },
}, { _id: false });

const FomoSignalRoiSchema = new Schema<IFomoSignalRoi>({
  mint: { type: String, required: true, unique: true, index: true },
  symbol: { type: String },
  initialMarketCap: { type: Number, default: 0 },
  latestMarketCap: { type: Number, default: 0 },
  latestRoi: { type: Number, default: 0 },
  maxRoi: { type: Number, default: 0 },
  firstSeenAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
  samples: { type: [RoiSampleSchema], default: [] },
});

// TTL. Was 3 days ("the daily report only needs a 24h lookback"), but that is
// not the only reader: SmartWalletPerformanceTracker derives roi7d/roi30d from
// these docs, and the daily/weekly class reports (and the MOON floor
// calibration in config.ts) join them over 7d/30d windows. With a 3-day TTL
// every "30-day" metric was silently a "≤3-day" metric. 31 days covers the
// widest consumer (30d) plus one day of slack.
//
// Changing a TTL on an existing index is NOT applied by Mongoose autoIndex
// (MongoDB answers IndexOptionsConflict). Run once after deploying:
//   node scripts/migrate-fomosignalroi-ttl.js
export const FOMO_SIGNAL_ROI_TTL_SEC = 31 * 24 * 3600;
FomoSignalRoiSchema.index({ firstSeenAt: 1 }, { expireAfterSeconds: FOMO_SIGNAL_ROI_TTL_SEC });

const FomoSignalRoi: Model<IFomoSignalRoi> =
  (mongoose.models.FomoSignalRoi as Model<IFomoSignalRoi>) ||
  mongoose.model<IFomoSignalRoi>('FomoSignalRoi', FomoSignalRoiSchema);

export default FomoSignalRoi;
