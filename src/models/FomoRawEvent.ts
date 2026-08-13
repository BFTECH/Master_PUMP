import mongoose, { Schema, Document } from 'mongoose';

/**
 * FomoRawEvent — Raw network payload capture for reverse engineering FOMO.
 * Used exclusively during Phase 0.5 of the Identity Correlation Engine.
 */
export interface IFomoRawEvent extends Document {
  endpoint: string;
  method: string;
  payload: any;
  headers: any;
  capturedAt: Date;
}

const FomoRawEventSchema = new Schema<IFomoRawEvent>({
  endpoint: { type: String, required: true },
  method: { type: String, required: true },
  payload: { type: Schema.Types.Mixed }, // Arbitrary JSON
  headers: { type: Schema.Types.Mixed },
  capturedAt: { type: Date, default: Date.now }
});

export default mongoose.model<IFomoRawEvent>('FomoRawEvent', FomoRawEventSchema);
