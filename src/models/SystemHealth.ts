import mongoose from 'mongoose';

/**
 * SystemHealth — documento único en MongoDB para compartir estado de salud
 * entre el proceso tg-bot y token-worker sin necesidad de IPC o Redis.
 */
const schema = new mongoose.Schema({
  key: { type: String, default: 'main', unique: true },
  // Rolling window: array of Unix timestamps (ms) of 429 errors
  errors429Timestamps: { type: [Number], default: [] },
  updatedAt: { type: Date, default: Date.now },
}, { strict: false });

export default mongoose.model('SystemHealth', schema);
