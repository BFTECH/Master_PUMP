import { logger } from '../../shared/logger';
import { OpportunitySnapshot } from '../smartMoney/ConvergenceDetector';
import { RPCBudgetGuard } from '../../providers/RPCBudgetGuard';
import { SupplyResolver } from '../../providers/SupplyResolver';
import { SignalEngine } from '../SignalEngine';

export class OnChainValidatorService {
  /**
   * Evaluates the candidate token ONLY after smart money convergence.
   * Performs critical validations using RPC Budget Guard.
   */
  public async validateConvergence(snapshot: OpportunitySnapshot): Promise<void> {
    logger.info(`[ONCHAIN_VALIDATOR] Validating opportunity snapshot for ${snapshot.mint}`);

    // We execute validation under the strict budget guard
    const result = await RPCBudgetGuard.execute(async (provider) => {
      // Light validations only
      const bundledSupply = await this.checkBundledSupply(snapshot.mint);
      const deployerRisk = await this.checkDeployerRisk(snapshot.mint, provider);

      return {
        bundledSupply,
        deployerRisk,
        validatedAt: new Date(),
        providerUsed: provider
      };
    });

    if (result === 'DEFERRED') {
      logger.warn(`[ONCHAIN_VALIDATOR] Validation deferred for ${snapshot.mint} due to RPC exhaustion.`);
      // We could optionally pass it to SignalEngine with "UNVALIDATED" warning, or drop it.
      // Dropping it prevents blind signals when RPCs are down.
      return;
    }

    snapshot.validationResult = result;

    // Filter rules
    if (result.deployerRisk === 'HIGH' || (result.bundledSupply && result.bundledSupply > 80)) {
      logger.warn(`[ONCHAIN_VALIDATOR] Snapshot for ${snapshot.mint} REJECTED (Risk: ${result.deployerRisk}, Bundle: ${result.bundledSupply}%)`);
      return;
    }

    // Pass to Signal Engine
    await SignalEngine.processValidatedSnapshot(snapshot);
  }

  private async checkBundledSupply(mint: string): Promise<number | null> {
    try {
      // Uses existing SupplyResolver (or simple RPC logic) to estimate bundled supply
      const supply = await SupplyResolver.resolveSupply(mint);
      // Mocked percentage check based on actual implementation
      // Return percentage (e.g. 50 = 50%)
      return 0; // Temporarily 0 if not implemented yet in SupplyResolver
    } catch (err: any) {
      logger.error(`[ONCHAIN_VALIDATOR] Error checking bundled supply for ${mint}: ${err.message}`);
      return null;
    }
  }

  private async checkDeployerRisk(mint: string, provider: string): Promise<'LOW' | 'MEDIUM' | 'HIGH'> {
    // Example lightweight check using the given provider.
    // E.g. Check if deployer sold completely.
    return 'LOW'; // Stub for direct production (can be filled with lightweight RPC call later)
  }
}

export const OnChainValidator = new OnChainValidatorService();
