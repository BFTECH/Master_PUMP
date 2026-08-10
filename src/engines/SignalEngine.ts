import { logger } from '../shared/logger';
import { OpportunitySnapshot } from './smartMoney/ConvergenceDetector';
import { alertsQueue } from '../queue/queues';
import Alert from '../models/Alert';

export class SignalEngineService {
  /**
   * Processes a validated opportunity snapshot:
   * 1. Creates an Alert document in MongoDB (for trazability + ROI tracking)
   * 2. Enqueues the alertId to BullMQ for Telegram delivery
   */
  public async processValidatedSnapshot(snapshot: OpportunitySnapshot): Promise<void> {
    logger.info(`[SIGNAL_ENGINE] Processing validated snapshot for ${snapshot.mint}`);

    // Build wallet attribution with FOMO context if available
    const walletAttribution = Array.from(snapshot.uniqueBuyers);

    // Determine validation status — fail-closed
    const validationPassed = snapshot.validationResult && snapshot.validationResult.deployerRisk !== 'UNKNOWN';
    const validationStatus = validationPassed ? 'PASSED' : 'UNKNOWN';

    // Create Alert document in MongoDB for trazability and ROI tracking
    try {
      const alertDoc = new Alert({
        tokenMint: snapshot.mint,
        alertType: 'smart_money_entry',
        scoreSnapshot: {
          alphaScore: 0,       // Not used in new system
          riskScore: 0,        // Not used in new system
          momentumScore: 0,    // Not used in new system
          buyVelocity: 0,      // Not used in new system
          smartMoneyCount: snapshot.smartWalletCount,
        },
        marketcapAtAlert: snapshot.marketCap,
        telegramSent: false,
        isShadow: false,
        engineVersion: 'legacy', // Reusing existing enum value for compatibility
        engineName: 'legacy',    // Reusing existing enum value for compatibility
      });

      await alertDoc.save();

      // Enqueue the alertId to BullMQ — compatible with existing alertWorker
      const job = await alertsQueue.add(
        'send-alert',
        {
          alertId: alertDoc._id.toString(),
          // Extra context for alertFormatter (accessed via job.data if needed)
          smartMoneyContext: {
            smartWalletCount: snapshot.smartWalletCount,
            eliteWalletCount: snapshot.eliteWalletCount,
            trustedWalletCount: snapshot.trustedWalletCount,
            convergenceTimeSec: snapshot.convergenceWindowSeconds,
            averageQuality: snapshot.averageQuality,
            maxQuality: snapshot.maxQuality,
            combinedConfidence: snapshot.combinedConfidence,
            weightedEvidence: snapshot.weightedEvidence,
            walletAttribution,
            validationStatus,
            deployerRisk: snapshot.validationResult?.deployerRisk || 'UNKNOWN',
            bundledSupply: snapshot.validationResult?.bundledSupply ?? null,
            fomoIdentities: snapshot.fomoIdentities,
          }
        },
        {
          jobId: `alert__${snapshot.mint}__${Date.now()}`,
          removeOnComplete: true,
          removeOnFail: false,
        }
      );

      logger.info(`[SIGNAL_ENGINE] Alert created (${alertDoc._id}) and dispatched to Telegram queue (Job ID: ${job.id})`);
    } catch (err: any) {
      logger.error(`[SIGNAL_ENGINE] Failed to create alert for ${snapshot.mint}: ${err.message}`);
    }
  }
}

export const SignalEngine = new SignalEngineService();
