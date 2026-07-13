import mongoose, { Schema, Document } from 'mongoose';

export interface IImmutableEvent extends Document {
  eventType: 'NEW_TOKEN' | 'TRADE' | 'MIGRATION';
  mint: string;
  timestamp: Date;
  data: any;
}

const ImmutableEventSchema = new Schema<IImmutableEvent>({
  eventType: { type: String, required: true, index: true },
  mint: { type: String, required: true, index: true },
  timestamp: { type: Date, default: Date.now, index: true },
  data: { type: Schema.Types.Mixed, required: true }
});

// Compound index for chronological querying of a token's events
ImmutableEventSchema.index({ mint: 1, timestamp: 1 });

export default mongoose.model<IImmutableEvent>('ImmutableEvent', ImmutableEventSchema);
