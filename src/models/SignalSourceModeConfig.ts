import mongoose, { Schema, Document } from 'mongoose';

export type SignalSourceMode = 'fomo_only' | 'all_sources' | 'single_elite';

export interface ISignalSourceModeConfig extends Document {
  key: 'signal_source_mode';           // singleton key
  mode: SignalSourceMode;              // current mode
  updatedBy: string;                   // who changed it
  updatedAt: Date;
}

const SignalSourceModeConfigSchema = new Schema<ISignalSourceModeConfig>({
  key: {
    type: String,
    enum: ['signal_source_mode'],
    required: true,
    unique: true,
    default: 'signal_source_mode',
  },
  mode: {
    type: String,
    enum: ['fomo_only', 'all_sources', 'single_elite'],
    required: true,
    default: 'all_sources',
  },
  updatedBy: { type: String, default: 'system' },
}, {
  timestamps: true,
});

// Ensure singleton: only one document with key='signal_source_mode'
SignalSourceModeConfigSchema.index(
  { key: 1 },
  { unique: true, name: 'idx_signal_source_mode_key' }
);

const SignalSourceModeConfig = mongoose.models.SignalSourceModeConfig as mongoose.Model<ISignalSourceModeConfig>
  || mongoose.model<ISignalSourceModeConfig>('SignalSourceModeConfig', SignalSourceModeConfigSchema);

export default SignalSourceModeConfig;
