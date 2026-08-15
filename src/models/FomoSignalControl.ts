import mongoose, { Schema, Document } from 'mongoose';

/**
 * FomoSignalControl — global pause/resume switch for FOMO signal sending.
 * =============================================================================
 * The Telegram bot (pulse-bot) and the signal pipeline (pulse-fomo) run in
 * separate processes, so the toggle cannot live in memory. It is persisted as a
 * singleton Mongo document and read (with a short cache) on every alert send,
 * so pausing from the bot immediately stops Telegram alert delivery while the
 * ledger/ROI observability keeps recording in the background.
 */
export interface IFomoSignalControl extends Document {
  key: 'fomo_signal_control';       // singleton key
  signalsPaused: boolean;           // true = suppress Telegram alerts
  pausedBy?: string;                // who paused it
  pausedAt?: Date;
  resumedBy?: string;               // who resumed it
  resumedAt?: Date;
  updatedAt: Date;
}

const FomoSignalControlSchema = new Schema<IFomoSignalControl>(
  {
    key: {
      type: String,
      enum: ['fomo_signal_control'],
      required: true,
      unique: true,
      default: 'fomo_signal_control',
    },
    signalsPaused: { type: Boolean, default: false },
    pausedBy: { type: String },
    pausedAt: { type: Date },
    resumedBy: { type: String },
    resumedAt: { type: Date },
  },
  { timestamps: true }
);

// Ensure singleton: only one document with key='fomo_signal_control'
FomoSignalControlSchema.index(
  { key: 1 },
  { unique: true, name: 'idx_fomo_signal_control_key' }
);

const FomoSignalControl =
  (mongoose.models.FomoSignalControl as mongoose.Model<IFomoSignalControl>) ||
  mongoose.model<IFomoSignalControl>('FomoSignalControl', FomoSignalControlSchema);

export default FomoSignalControl;
