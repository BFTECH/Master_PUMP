import mongoose, { Schema, Document } from 'mongoose';

export interface IFomoIdentity extends Document {
  wallet: string;
  handle?: string;
  displayName?: string;
  followers?: number;
  following?: number;
  avatar?: string;
  source: string;
  discoveredAt: Date;
  lastUpdated: Date;
}

const FomoIdentitySchema = new Schema<IFomoIdentity>({
  wallet: { type: String, required: true, unique: true, index: true },
  handle: { type: String, index: true },
  displayName: { type: String },
  followers: { type: Number, default: 0 },
  following: { type: Number, default: 0 },
  avatar: { type: String },
  source: { type: String, default: 'fomoscan' },
  discoveredAt: { type: Date, default: Date.now },
  lastUpdated: { type: Date, default: Date.now },
});

export default mongoose.model<IFomoIdentity>('FomoIdentity', FomoIdentitySchema);
