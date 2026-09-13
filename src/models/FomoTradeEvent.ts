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

  // ── Chain context ─────────────────────────────────────────────────────────
  // FOMO trades span multiple chains (Solana=1399811149, BNB=56, Monad=143,
  // Base=8453, Robinhood=4663, Ethereum=1). The feed signal source only emits
  // Solana-native swaps, so we persist the network ids of both legs.
  inNetworkId?: number;
  outNetworkId?: number;
  
  // Correlation tracking
  processed: boolean;
  correlationStatus: 'PENDING' | 'IGNORED' | 'UNMATCHED' | 'TRADE_MATCHED' | 'RESOLVED' | 'NO_CANDIDATES' | 'CANDIDATE_FOUND' | 'CONFLICT';

  // ── V2 attribution evidence (populated by the composite matcher) ──────────
  matchedSignature?: string;   // Solana tx signature selected by the composite matcher
  matchedPool?: string;        // GeckoTerminal pool selected
  matchScore?: number;         // composite match score 0..1
  direction?: 'BUY' | 'SELL' | 'UNKNOWN'; // resolved swap direction

  // ── Feed-based realtime signal (handle → trade, NO wallet required) ───────
  // Set by FomoFeedSignalSource once it emits this event as a BUY/SELL signal
  // into the convergence pipeline. Independent of the on-chain attribution
  // status above (the feed is the authoritative realtime activity source).
  feedSignaledAt?: Date;

  // ── Latency probe (measurement ONLY — no decision reads these) ────────────
  // detectedAt = the moment the scraper poll FIRST returned this swap (set on
  // insert only, so a re-forward never rewrites the first sighting). Together
  // with createdAt (trade time), ingestedAt (arrival) and feedSignaledAt
  // (consumption) it yields the end-to-end freshness chain:
  //   createdAt → detectedAt → ingestedAt → feedSignaledAt
  // latencyProbe records the polling tier that scheduled that poll, the handle's
  // position in the work-set and the pass number, so percentiles can be sliced
  // per tier (see scripts/fomo-latency-report.js).
  detectedAt?: Date;
  latencyProbe?: {
    tier?: 'hot' | 'warm' | 'cold' | null;
    rank?: number | null;
    pass?: number | null;
  };

  // ── Ingestion timestamp (when OUR pipeline received it) ───────────────────
  // createdAt is the trade's ORIGINAL timestamp from fomo (swap.createdAt), which
  // can lag behind ingestion (relay latency / scraper re-crawl), causing the feed
  // watermark to skip late-arriving events forever. ingestedAt is set at first
  // insert by the trade-event endpoint and is the ONLY monotonic-safe cursor.
  ingestedAt?: Date;

  // ── Full raw swap payload (forensic) ──────────────────────────────────────
  // The complete /v2/users/{id}/swaps responseObject.swaps[i] object as
  // received from fomo.family, preserved verbatim for offline forensic work
  // (the live feed only retains recent swaps).
  rawSwap?: Record<string, any>;

  // ── GeckoTerminal snapshot captured at INGESTION time ───────────────────
  // Preserves the recent /pools + /trades data before it scrolls off page 1,
  // so the attribution backtest can be re-run offline (no rate limits).
  gtSnapshot?: {
    pools: string[];
    trades: Array<{
      txHash: string;
      pool: string;
      fromToken: string;
      toToken: string;
      fromAmount: number;
      toAmount: number;
      blockTimestamp: number;
    }>;
    capturedAt: Date;
  };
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

  inNetworkId: { type: Number },
  outNetworkId: { type: Number },
  
  processed: { type: Boolean, default: false },
  correlationStatus: { 
    type: String, 
    enum: ['PENDING', 'IGNORED', 'UNMATCHED', 'TRADE_MATCHED', 'RESOLVED', 'NO_CANDIDATES', 'CANDIDATE_FOUND', 'CONFLICT'], 
    default: 'PENDING' 
  },

  matchedSignature: { type: String },
  matchedPool: { type: String },
  matchScore: { type: Number },
  direction: { type: String, enum: ['BUY', 'SELL', 'UNKNOWN'] },

  feedSignaledAt: { type: Date },
  ingestedAt: { type: Date },
  detectedAt: { type: Date },
  latencyProbe: { type: Schema.Types.Mixed },
  rawSwap: { type: Schema.Types.Mixed },

  gtSnapshot: {
    pools: [{ type: String }],
    trades: [{
      txHash: { type: String },
      pool: { type: String },
      fromToken: { type: String },
      toToken: { type: String },
      fromAmount: { type: Number },
      toAmount: { type: Number },
      blockTimestamp: { type: Number },
    }],
    capturedAt: { type: Date },
  }
});

// Indexes for fast lookup
FomoTradeEventSchema.index({ fomoHandle: 1, createdAt: -1 });
FomoTradeEventSchema.index({ processed: 1 });
// Serves the feed poll query ({ feedSignaledAt: { $exists: false }, ingestedAt: { $gte } }
// sorted by ingestedAt) that runs every FEED_SIGNAL_POLL_MS — avoids a full collection
// scan + in-memory sort on the 50k+ event collection (audit point 7).
FomoTradeEventSchema.index({ feedSignaledAt: 1, ingestedAt: -1 });
// Serves the latency report window scan (scripts/fomo-latency-report.js).
FomoTradeEventSchema.index({ ingestedAt: -1, 'latencyProbe.tier': 1 });

// TTL Index: Auto-expire raw swap events after 14 days to keep collection bounded
FomoTradeEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 14 });

export default mongoose.model<IFomoTradeEvent>('FomoTradeEvent', FomoTradeEventSchema);
