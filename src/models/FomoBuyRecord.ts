import mongoose, { Schema, Document } from 'mongoose';

/**
 * FomoBuyRecord — Immutable Event Ledger for FOMO BUY Detections
 * ================================================================
 * Persists EVERY buy event detected by StrictBuyDetector for FOMO-monitored
 * wallets. This is a pure observability layer — it does NOT influence
 * Telegram alerts, convergence decisions, or any other system behavior.
 *
 * Purpose:
 *   1. Full visibility into FOMO BUY volume (currently invisible to MongoDB)
 *   2. Confidence distribution analysis (HIGH vs MEDIUM)
 *   3. SOL amount distribution per wallet/token
 *   4. Forward performance backtesting (future: link to ROI snapshots)
 *   5. Foundation for FOMO SignalEvaluator quality model (P3)
 *
 * Unique constraint: `signature` — one record per on-chain transaction.
 * TTL: 90 days auto-expiry to keep collection bounded.
 */

export interface IFomoBuyRecord extends Document {
  // ── Identity ──────────────────────────────────────────────────────────
  wallet: string;
  handle?: string;

  // ── Transaction ───────────────────────────────────────────────────────
  tokenMint: string;
  signature: string;

  // ── Trade ─────────────────────────────────────────────────────────────
  solSpent: number;           // SOL spent (excluding fee), from StrictBuyDetector
  quoteSpent?: number;        // Original quote amount spent (e.g. 500 USDC)
  quoteSymbol?: string;       // SOL, USDC, USDT
  tokenReceived: number;      // Token amount received

  // ── Detector Context ──────────────────────────────────────────────────
  confidence: 'HIGH' | 'MEDIUM' | 'NONE';
  detectionReason: string;       // Full reason string from StrictBuyDetector
  swapProgramDetected: boolean;  // Was a known swap program found?
  swapProgram?: string;          // Human-readable name (e.g., "PumpFun", "Jupiter_v6")

  // ── FOMO Identity Context ─────────────────────────────────────────────
  fomoTiers: string[];           // Tiers at detection time (e.g., ["DISCOVERED", "SMART_MONEY"])
  fomoVerified: boolean;         // Was the wallet verified by FomoScan?

  // ── SmartWallet Intelligence ──────────────────────────────────────────
  smartWalletReputation?: string;  // ELITE / TRUSTED / OBSERVED / etc.
  qualityScore?: number;           // 0-1 scale from SmartWallet model

  // ── Market Context (if available without extra RPC) ───────────────────
  marketCap?: number;
  liquidity?: number;

  // ── Temporal ──────────────────────────────────────────────────────────
  detectedAt: Date;              // When the buy was detected
  detectionLatencyMs?: number;   // Detection latency (ms)

  // ── P2 Historical Reconstruction ──────────────────────────────────────
  tokenCreationTimestamp?: Date; // Actual token mint creation (if available)
  pairCreatedTimestamp?: Date;   // DexScreener pair creation
  tokenAgeSeconds?: number;
  pairAgeSeconds?: number;
  currentQualityScore?: number;  // Snapshot of current score for backtest
  
  historicalRoi?: {
    roi5m?: number;
    roi15m?: number;
    roi30m?: number;
    roi60m?: number;
    maxRoi60m?: number;
    maxDrawdown60m?: number;
  };

  // ── System ────────────────────────────────────────────────────────────
  source: string;                // Always 'fomo_wallet_monitor' for now
  createdAt: Date;
}

const FomoBuyRecordSchema = new Schema<IFomoBuyRecord>({
  // Identity
  wallet: { type: String, required: true, index: true },
  handle: { type: String },

  // Transaction
  tokenMint: { type: String, required: true, index: true },
  signature: { type: String, required: true, unique: true },

  // Trade
  solSpent: { type: Number, required: true },
  quoteSpent: { type: Number },
  quoteSymbol: { type: String, default: 'SOL' },
  tokenReceived: { type: Number, default: 0 },

  // Detector context
  confidence: { type: String, enum: ['HIGH', 'MEDIUM', 'NONE'], required: true },
  detectionReason: { type: String },
  swapProgramDetected: { type: Boolean, default: false },
  swapProgram: { type: String },

  // FOMO identity
  fomoTiers: [{ type: String }],
  fomoVerified: { type: Boolean, default: false },

  // SmartWallet intelligence
  smartWalletReputation: { type: String },
  qualityScore: { type: Number },

  // Market context
  marketCap: { type: Number },
  liquidity: { type: Number },

  // Temporal
  detectedAt: { type: Date, required: true },
  detectionLatencyMs: { type: Number },

  // System
  source: { type: String, default: 'fomo_wallet_monitor' },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 90 }, // 90 days TTL
});

// ── Indexes for analytical queries ──────────────────────────────────────
// Time-series: "show me all buys in the last 24h"
FomoBuyRecordSchema.index({ detectedAt: -1 });

// Wallet analysis: "show me all buys from wallet X"
FomoBuyRecordSchema.index({ wallet: 1, detectedAt: -1 });

// Token analysis: "how many wallets bought token Y?"
FomoBuyRecordSchema.index({ tokenMint: 1, detectedAt: -1 });

// Confidence distribution: "HIGH vs MEDIUM breakdown"
FomoBuyRecordSchema.index({ confidence: 1, detectedAt: -1 });

export default mongoose.model<IFomoBuyRecord>('FomoBuyRecord', FomoBuyRecordSchema);
