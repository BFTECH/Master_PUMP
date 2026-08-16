export class FomoCalibration {
  /**
   * Translates a raw FomoIntelligenceScore (0-100) into a calibrated probability (0.0 - 1.0).
   *
   * ⚠️ PROVISIONAL IMPLEMENTATION (uncalibrated): currently a pure linear
   * mapping `score / 100` — it is NOT a statistical probability, so the alert
   * caption labels it "Confianza", never "Probabilidad".
   *
   * TODO(calibration) — actionable, with a clear exit condition:
   * Replace this linear mapping with empirical outcome buckets once there is
   * enough closed-outcome history: when the `FomoSignalRoi` collection holds
   * ≥ N docs (tunable — start at 200) whose `firstSeenAt` is older than the
   * outcome horizon (e.g. 24h), so their `maxRoi` is a stable observed outcome.
   * Then map rawScore buckets (50-59, 60-69, ...) → observed success rate
   * (fraction of signals whose maxRoi ≥ target within the horizon) and
   * interpolate between buckets. Keep the linear fallback until then.
   *
   * @param rawScore 0-100 score from FomoConvergenceIntelligence
   * @returns Calibrated probability (0.0 - 1.0)
   */
  public calibrate(rawScore: number): number {
    // Basic clamping to ensure valid input
    const score = Math.max(0, Math.min(100, rawScore));
    
    // Provisional linear mapping
    return score / 100.0;
  }
}

export const fomoCalibration = new FomoCalibration();
