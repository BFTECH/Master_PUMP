import mongoose, { Schema, Document } from 'mongoose';

export type ExecutionTradeStatus = 'active' | 'completed' | 'cancelled';
export type ExecutionExitType = 'soft' | 'hard' | 'momentum' | 'trailing' | null;

export interface IExecutionTrade extends Document {
  alertId: mongoose.Types.ObjectId;
  tokenMint: string;
  symbol: string;
  status: ExecutionTradeStatus;
  phase: number; // 1 = Probe, 2 = Confirmation, 3 = Expansion
  positionSize: number; // base capital scaling factor (0.0 - 1.0)
  liquidityFactor: number; // liquidity sizing modifier (0.0 - 1.0)
  finalSize: number; // adjusted sizing = positionSize * liquidityFactor
  allocatedSol: number; // total SOL allocated to this position
  entryMc: number; // weighted average marketcap at entries
  theoreticalEntryMc: number; // marketcap at alert creation
  exitMc?: number; // average marketcap at exits
  theoreticalExitMc?: number; // marketcap at final close
  peakMc: number; // highest marketcap observed during trade
  trailStopMc: number; // current trailing stop marketcap threshold
  trendStopMc: number; // trend stop threshold (based on M decay)
  riskStopMc: number; // risk stop threshold (based on E rise)
  realizedPnL?: number; // PnL % based on actual entry/exit MCs
  theoreticalPnL?: number; // PnL % based on alert/close MCs
  eer?: number; // Execution Efficiency Ratio: realizedPnL / theoreticalPnL
  raEer?: number; // Risk-Adjusted EER
  exitType: ExecutionExitType;
  lastUpdateTime: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ExecutionTradeSchema: Schema = new Schema(
  {
    alertId: { type: Schema.Types.ObjectId, ref: 'Alert', required: true, index: true },
    tokenMint: { type: String, required: true, index: true },
    symbol: { type: String, required: true },
    status: { type: String, enum: ['active', 'completed', 'cancelled'], default: 'active', index: true },
    phase: { type: Number, enum: [1, 2, 3], default: 1 },
    positionSize: { type: Number, default: 0 },
    liquidityFactor: { type: Number, default: 0 },
    finalSize: { type: Number, default: 0 },
    allocatedSol: { type: Number, default: 0 },
    entryMc: { type: Number, default: 0 },
    theoreticalEntryMc: { type: Number, default: 0 },
    exitMc: { type: Number },
    theoreticalExitMc: { type: Number },
    peakMc: { type: Number, default: 0 },
    trailStopMc: { type: Number, default: 0 },
    trendStopMc: { type: Number, default: 0 },
    riskStopMc: { type: Number, default: 0 },
    realizedPnL: { type: Number },
    theoreticalPnL: { type: Number },
    eer: { type: Number },
    raEer: { type: Number },
    exitType: { type: String, enum: ['soft', 'hard', 'momentum', 'trailing', null], default: null },
    lastUpdateTime: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

export default mongoose.model<IExecutionTrade>('ExecutionTrade', ExecutionTradeSchema);
