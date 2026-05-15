import mongoose, { Schema, Document } from 'mongoose';

export interface IProject extends Document {
  tokenAddress?: string;
  masterWallet?: string; // Address of the master wallet
  name?: string;
  status: 'active' | 'paused' | 'stopped';
  monitoringInterval?: number; // en milisegundos (0 o undefined = apagado)
  lastMonitorRun?: Date;
  updatedAt: Date;
}

const ProjectSchema: Schema = new Schema({
  tokenAddress: { type: String },
  masterWallet: { type: String },
  name: { type: String },
  status: { type: String, enum: ['active', 'paused', 'stopped'], default: 'active' },
  monitoringInterval: { type: Number, default: 0 },
  lastMonitorRun: { type: Date, default: new Date(0) },
  updatedAt: { type: Date, default: Date.now },
});

export default mongoose.model<IProject>('Project', ProjectSchema);
