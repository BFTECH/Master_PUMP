import mongoose, { Schema, Document } from 'mongoose';

export interface ISignalSourceModeConfig extends Document {
  key: 'signal_source_mode';           // singleton key
  topTraders: string[];                // selected handles (max 20)
  blacklist: string[];                 // blocked handles (never alerted, mutually exclusive with topTraders)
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
  topTraders: {
    type: [String],
    default: [],
    validate: {
      validator: function(v: string[]) {
        return v.length <= 20;
      },
      message: 'Cannot select more than 20 Top Traders.'
    }
  },
  blacklist: {
    type: [String],
    default: [],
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
