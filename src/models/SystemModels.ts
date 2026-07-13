import mongoose from 'mongoose';

/**
 * SystemModel represents the trained LightGBM / Decision Tree models
 * stored in MongoDB for dynamic hot-reloading by ONNXInferenceEngine.
 */
const schema = new mongoose.Schema({
  modelKey: { type: String, required: true, unique: true }, // 'model_a_survival', 'model_b_roi_q50', 'model_b_roi_q10', 'model_b_roi_q90', 'model_c_meta'
  baseScore: { type: Number, default: 0.0 },
  trees: { type: Array, default: [] },
  updatedAt: { type: Date, default: Date.now }
}, { strict: false });

export default mongoose.model('SystemModel', schema);
