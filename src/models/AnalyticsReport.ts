import mongoose, { Schema, Document } from 'mongoose';

export interface IAnalyticsReport extends Document {
  timestamp: Date;
  reportContent: string;
  metrics?: Record<string, any>;
}

const AnalyticsReportSchema = new Schema<IAnalyticsReport>({
  timestamp: { type: Date, default: Date.now, index: true },
  reportContent: { type: String, required: true },
  metrics: { type: Schema.Types.Mixed }
});

const model = mongoose.models.AnalyticsReport || mongoose.model<IAnalyticsReport>('AnalyticsReport', AnalyticsReportSchema);
export default model as mongoose.Model<IAnalyticsReport>;
