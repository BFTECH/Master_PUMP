import mongoose, { Schema, Document } from 'mongoose';

export interface IProject extends Document {
  tokenAddress?: string;
  masterWallet?: string;
  name?: string;
  status: 'active' | 'paused' | 'stopped';
  monitoringInterval?: number;
  lastMonitorRun?: Date;
  // Microtráfico config
  microtrafficEnabled: boolean;
  microtrafficDelayMin: number;  // segundos
  microtrafficDelayMax: number;  // segundos
  microtrafficBuyMin: number;    // SOL
  microtrafficBuyMax: number;    // SOL
  dryRunEnabled?: boolean;
  whaleAlertsEnabled?: boolean;

  // Partner
  partnerGroupId?: string;
  updatedAt: Date;
}

const ProjectSchema: Schema = new Schema({
  tokenAddress: { type: String },
  masterWallet: { type: String },
  name: { type: String },
  status: { type: String, enum: ['active', 'paused', 'stopped'], default: 'active' },
  monitoringInterval: { type: Number, default: 0 },
  lastMonitorRun: { type: Date, default: new Date(0) },
  microtrafficEnabled: { type: Boolean, default: false },
  microtrafficDelayMin: { type: Number, default: 60 },  // 60s mínimo (RPC público safe)
  microtrafficDelayMax: { type: Number, default: 120 }, // 120s máximo (RPC público safe)
  microtrafficBuyMin: { type: Number, default: 0.001 },
  microtrafficBuyMax: { type: Number, default: 0.01 },
  dryRunEnabled: { type: Boolean, default: false },
  whaleAlertsEnabled: { type: Boolean, default: true },
  partnerGroupId: { type: String, default: '' },
  updatedAt: { type: Date, default: Date.now },
});

export default mongoose.model<IProject>('Project', ProjectSchema);
