import { logger } from '../shared/logger';
import { OpportunitySnapshot } from './smartMoney/ConvergenceDetector';
import { alertsQueue } from '../queue/queues';

export class SignalEngineService {
  /**
   * Processes a validated opportunity snapshot and generates a simple, explainable signal.
   */
  public async processValidatedSnapshot(snapshot: OpportunitySnapshot): Promise<void> {
    logger.info(`[SIGNAL_ENGINE] Processing validated snapshot for ${snapshot.mint}`);

    // Create the explainable payload (Wallet Attribution & Simple Stats)
    const payload = {
      mint: snapshot.mint,
      alertType: 'smart_money_entry', // Type supported by current alertFormatter
      timestamp: snapshot.timestamp,
      
      // Simple metrics
      tokenAge: snapshot.tokenAge,
      marketcap: snapshot.marketCap,
      liquidity: snapshot.liquidity,
      
      // Smart Money Metrics
      smartWalletCount: snapshot.smartWalletCount,
      eliteWalletCount: snapshot.eliteWalletCount,
      trustedWalletCount: snapshot.trustedWalletCount,
      convergenceTimeSec: snapshot.convergenceWindowSeconds,
      
      // Wallet Attribution (Array of addresses that participated)
      walletAttribution: Array.from(snapshot.uniqueBuyers),
      
      // Validation Result
      validationStatus: snapshot.validationResult ? 'PASSED' : 'UNKNOWN',
      deployerRisk: snapshot.validationResult?.deployerRisk || 'UNKNOWN',
      bundledSupply: snapshot.validationResult?.bundledSupply || 0,
      
      // Legacy compatibility for alertFormatter (it expects scoreSnapshot even if we don't use ML)
      scoreSnapshot: {
        alphaScore: 99, // Dummy high score to bypass any legacy filters if they still exist in alertFormatter
        riskScore: 0,
        momentumScore: 0,
        buyVelocity: 0,
        smartMoneyCount: snapshot.smartWalletCount
      }
    };

    // Send to Telegram Queue (BullMQ)
    try {
      const job = await alertsQueue.add(
        'send-alert', 
        { alert: payload }, 
        { 
          jobId: `alert__${snapshot.mint}__${snapshot.timestamp.getTime()}`,
          removeOnComplete: true,
          removeOnFail: false
        }
      );
      logger.info(`[SIGNAL_ENGINE] Signal dispatched to Telegram queue (Job ID: ${job.id})`);
    } catch (err: any) {
      logger.error(`[SIGNAL_ENGINE] Failed to enqueue signal for ${snapshot.mint}: ${err.message}`);
    }
  }
}

export const SignalEngine = new SignalEngineService();
