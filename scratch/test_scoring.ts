import { connectDB } from '../src/utils/db';
import { ONNXInferenceEngine } from '../src/engines/alpha/ONNXInferenceEngine';
import { QueueManager } from '../src/queue/QueueManager';
import mongoose from 'mongoose';

async function main() {
  console.log("Starting verification...");
  
  // 1. Connect DB
  await connectDB();

  // 2. Test ONNXInferenceEngine initialization and database hot-reloading
  console.log("Initializing ONNXInferenceEngine...");
  ONNXInferenceEngine.initialize();
  
  // Wait a bit to allow the background async DB model load to finish
  console.log("Waiting 3 seconds for async MongoDB hot-reload...");
  await new Promise(resolve => setTimeout(resolve, 3000));

  // Verify predictions can be run with modelA
  const mockFeatures: Record<string, number> = {
    ofi_15s_slope: 0.5,
    ofi_15s_volatility: 0.1,
    ofi_15s_persistence: 0.8,
    ofi_60s_slope: 0.2,
    ofi_60s_volatility: 0.05,
    ofi_60s_persistence: 0.9,
    mc_slope: 1000.0,
    mc_curvature: 5.0,
    liq_slope: 500.0,
    entropy_slope: -0.1,
    smart_money_ratio_final: 0.15,
    velocity_final: 25.0
  };

  console.log("Running mock prediction with features...");
  const result = ONNXInferenceEngine.predict(mockFeatures);
  console.log("Prediction Result:", JSON.stringify(result, null, 2));

  // 3. Test Redis Lock Concurrency
  console.log("Testing Redis lock concurrency...");
  const redis = QueueManager.getRedisConnection();
  const lockKey = "lock:alert:test_token_mint_123";
  
  // Clean lock first
  await redis.del(lockKey);
  
  // Acquire lock 1
  const lock1 = await redis.set(lockKey, 'locked', 'PX', 5000, 'NX');
  console.log("Acquire Lock 1 (Expected 'OK'):", lock1);

  // Try acquiring lock 2 (should fail / return null)
  const lock2 = await redis.set(lockKey, 'locked', 'PX', 5000, 'NX');
  console.log("Acquire Lock 2 (Expected null):", lock2);

  // Release lock
  await redis.del(lockKey);
  console.log("Released Lock.");

  console.log("Verification finished successfully!");
  
  // Close connections
  await QueueManager.closeAll();
  await mongoose.disconnect();
  process.exit(0);
}

main().catch(err => {
  console.error("Verification failed:", err);
  process.exit(1);
});
