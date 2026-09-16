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

// TTL: drop after 3 days — the daily report only needs a 24h lookback.
FomoSignalRoiSchema.index({ firstSeenAt: 1 }, { expireAfterSeconds: 3 * 24 * 3600 });

const FomoSignalRoi: Model<IFomoSignalRoi> =
  (mongoose.models.FomoSignalRoi as Model<IFomoSignalRoi>) ||
  mongoose.model<IFomoSignalRoi>('FomoSignalRoi', FomoSignalRoiSchema);

export default FomoSignalRoi;
