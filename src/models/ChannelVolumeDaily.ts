import mongoose, { Schema, Document } from 'mongoose';

/**
 * ChannelVolumeDaily — one row per UTC day with the number of NEW messages the
 * bot actually posted to each channel.
 *
 * Durable history for the Redis counters (FomoAlertService), which expire after
 * 45 days. Without this row the volume comparison the MOON_TOKEN floor gate made
 * necessary would be impossible to reconstruct.
 */
export interface IChannelVolumeDaily extends Document {
  dateKey: string; // YYYY-MM-DD (UTC)
  free: number;
  pro: number;
  updatedAt: Date;
}

const ChannelVolumeDailySchema = new Schema<IChannelVolumeDaily>({
  dateKey: { type: String, required: true, unique: true },
  free: { type: Number, default: 0 },
  pro: { type: Number, default: 0 },
  updatedAt: { type: Date, default: Date.now },
});

// 400 days of history is more than any comparison needs. The TTL lives on
// updatedAt (a Date) rather than dateKey: a TTL index cannot sit on a String, and
// declaring a second index on dateKey alongside `unique: true` makes mongoose
// warn about a duplicate index definition.
ChannelVolumeDailySchema.index({ updatedAt: 1 }, { expireAfterSeconds: 400 * 24 * 60 * 60 });

const ChannelVolumeDaily: mongoose.Model<IChannelVolumeDaily> =
  (mongoose.models.ChannelVolumeDaily as mongoose.Model<IChannelVolumeDaily>) ||
  mongoose.model<IChannelVolumeDaily>('ChannelVolumeDaily', ChannelVolumeDailySchema);

export default ChannelVolumeDaily;
