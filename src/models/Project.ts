import mongoose, { Schema, Document } from 'mongoose';

export interface IProject extends Document {
  tokenAddress?: string;
  masterWallet?: string;
  name?: string;
  status: 'active' | 'paused' | 'stopped';
  monitoringInterval?: number;
  lastMonitorRun?: Date;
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
  dryRunEnabled: { type: Boolean, default: false },
  whaleAlertsEnabled: { type: Boolean, default: true },
  partnerGroupId: { type: String, default: '' },
  // BUG-10 FIX: updatedAt ya no es manual — se gestiona por { timestamps: true }
}, { timestamps: true });

export default mongoose.model<IProject>('Project', ProjectSchema);
