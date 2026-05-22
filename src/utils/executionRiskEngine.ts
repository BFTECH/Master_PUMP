import { LAMPORTS_PER_SOL } from '@solana/web3.js';

interface Reservation {
  id: string;
  amount: number;
  timestamp: number;
  settled: boolean;
}

export class ExecutionRiskEngine {
  private static instance: ExecutionRiskEngine;
  
  private reservations: Map<string, Reservation> = new Map();
  private maxGlobalBudget: number = process.env.MAX_GLOBAL_PANIC_BUDGET ? parseFloat(process.env.MAX_GLOBAL_PANIC_BUDGET) * LAMPORTS_PER_SOL : 3 * LAMPORTS_PER_SOL;
  
  private SHORT_WINDOW_MS = 60 * 1000;
  private LONG_WINDOW_MS = 300 * 1000;

  private constructor() {}

  public static getInstance(): ExecutionRiskEngine {
    if (!ExecutionRiskEngine.instance) {
      ExecutionRiskEngine.instance = new ExecutionRiskEngine();
    }
    return ExecutionRiskEngine.instance;
  }

  private cleanExpiredReservations() {
    const now = Date.now();
    for (const [id, res] of this.reservations.entries()) {
      if (res.settled) {
        if (now - res.timestamp > this.LONG_WINDOW_MS) {
          this.reservations.delete(id);
        }
      } else {
        if (now - res.timestamp > this.SHORT_WINDOW_MS) {
          // Unsettled intent expired, free up budget
          this.reservations.delete(id);
        }
      }
    }
  }

  private calculateSpentAndReserved(): { totalSpent: number, totalReserved: number } {
    let totalSpent = 0;
    let totalReserved = 0;
    for (const res of this.reservations.values()) {
      if (res.settled) totalSpent += res.amount;
      else totalReserved += res.amount;
    }
    return { totalSpent, totalReserved };
  }

  /**
   * Calculates the dynamic fee parameters and reserves the budget.
   * Uses Continuous Decay log-scaling and pseudo-Gaussian jitter.
   */
  public reserveFee(walletId: string, expectedSolValue: number): { maxLamports: number, priorityLevel: string, reservationId: string } {
    this.cleanExpiredReservations();

    const { totalSpent, totalReserved } = this.calculateSpentAndReserved();
    const currentStress = totalSpent + totalReserved;
    
    // Continuous Degradation based on Budget Stress Index
    // stressIndex: 1.0 (no stress) -> 0.1 (max stress)
    const budgetStressIndex = Math.max(0.1, 1 - (currentStress / this.maxGlobalBudget));

    // Calculate Dynamic Fee Percentage using Continuous Decay
    const volumeInSol = expectedSolValue / LAMPORTS_PER_SOL;
    // Log scaling: 0.1 SOL -> 3%, 1 SOL -> 2.3%, 10 SOL -> 1.5%, 100 SOL -> 1%
    // Formula: 0.03 / log10(10 + volume * 2)
    const baseFeePercent = 0.03 / Math.log10(10 + (volumeInSol * 2));

    // Jitter Gaussiano (±5%)
    const batesDist = (Math.random() + Math.random() + Math.random()) / 3;
    const jitterMultiplier = 0.95 + (batesDist * 0.10);
    const finalFeePercent = baseFeePercent * jitterMultiplier;

    // Base maxLamports
    let dynamicMaxLamports = Math.floor(expectedSolValue * finalFeePercent);
    
    // Apply budget stress degradation
    dynamicMaxLamports = Math.floor(dynamicMaxLamports * budgetStressIndex);
    
    // Hard floors and caps per wallet
    // Cap at 3M lamports (0.003 SOL) to stay within the gas buffer reserved during allocation
    dynamicMaxLamports = Math.max(10000, Math.min(dynamicMaxLamports, 3000000)); // Min 0.00001, Max 0.003 SOL

    // Priority Level Degradation
    let priorityLevel = "veryHigh";
    if (budgetStressIndex < 0.3) priorityLevel = "medium";
    else if (budgetStressIndex < 0.7) priorityLevel = "high";

    // Idempotency Layer: Reserve fee under an ID
    const reservationId = `res_${walletId}_${Date.now()}_${Math.floor(Math.random()*1000)}`;
    
    // Check if walletId already has a pending reservation to avoid double counting on fast retries
    // Actually, we could just use walletId as the key if it's 1 token panic sell.
    // For safety, we use walletId directly for the active intent slot to override previous pending intents
    this.reservations.set(walletId, {
      id: walletId,
      amount: dynamicMaxLamports,
      timestamp: Date.now(),
      settled: false
    });

    return { maxLamports: dynamicMaxLamports, priorityLevel, reservationId: walletId };
  }

  /**
   * Confirms the execution of the transaction to transition from intent to settled.
   */
  public settleFee(reservationId: string) {
    const res = this.reservations.get(reservationId);
    if (res) {
      res.settled = true;
      res.timestamp = Date.now(); // reset timer for the long window
    }
  }
}
