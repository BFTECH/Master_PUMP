import { logger } from '../../shared/logger';
import { OpportunitySnapshot } from '../smartMoney/ConvergenceDetector';
import { RPCBudgetGuard } from '../../providers/RPCBudgetGuard';
import { SupplyResolver } from '../../providers/SupplyResolver';
import { SignalEngine } from '../SignalEngine';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { PublicKey } from '@solana/web3.js';
import Token from '../../models/Token';
import SmartWallet from '../../models/SmartWallet';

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
      // Dropping it prevents blind signals when RPCs are down.
      return;
    }

    snapshot.validationResult = result;

    if (result.bundledSupply?.status === 'UNKNOWN' || result.bundledSupply?.status === 'ERROR' || result.deployerRisk === 'UNKNOWN') {
      logger.warn(`[ONCHAIN_VALIDATOR] Snapshot for ${snapshot.mint} REJECTED due to UNKNOWN/ERROR validation status.`);
      return;
    }

    // Filter rules
    if (result.deployerRisk === 'HIGH' || (result.bundledSupply?.value !== undefined && result.bundledSupply.value > 80)) {
      logger.warn(`[ONCHAIN_VALIDATOR] Snapshot for ${snapshot.mint} REJECTED (Risk: ${result.deployerRisk}, Bundle: ${result.bundledSupply?.value?.toFixed(2)}%)`);
      return;
    }

    // Pass to Signal Engine
    await SignalEngine.processValidatedSnapshot(snapshot);
  }

  /**
   * Veredicto crítico de seguridad para un mint: supply bundlado + riesgo del
   * deployer. Devuelve `false` solo con evidencia positiva de peligro
   * (deployer HIGH o >80% del supply en el top-5 de holders); UNKNOWN no
   * bloquea, porque la ausencia de dato no es prueba de riesgo.
   *
   * Es PÚBLICO y de una sola fuente a propósito: el detector de convergencia
   * necesita exactamente esta regla y antes la invocaba con
   * `(OnChainValidator as any).checkBundledSupply/checkDeployerRisk`, dos
   * métodos privados. Eso compila hoy, pero un rename o una eliminación no
   * rompía la compilación: lanzaba un TypeError en runtime que el `catch` del
   * detector se tragaba devolviendo "seguro" — la compuerta de seguridad
   * quedaba desactivada en silencio.
   */
  public async isCriticallySafe(mint: string, provider: string = 'helius'): Promise<boolean> {
    const bundledSupply = await this.checkBundledSupply(mint);
    const deployerRisk = await this.checkDeployerRisk(mint, provider);
    return !(deployerRisk === 'HIGH' || (bundledSupply?.value !== undefined && bundledSupply.value > 80));
  }

  private async checkBundledSupply(mint: string): Promise<{ value: number, status: 'VALID' | 'UNKNOWN' | 'ERROR' }> {
    try {
      const supply = await SupplyResolver.resolveSupply(mint);
      if (!supply || supply <= 0) return { value: -1, status: 'UNKNOWN' };

      const largestAccounts = await RpcPoolManager.executeWithTierFallback('analysis', async (connection) => {
        return await connection.getTokenLargestAccounts(new PublicKey(mint));
      });

      if (!largestAccounts || !largestAccounts.value) {
        return { value: -1, status: 'UNKNOWN' };
      }

      // Sum top 5 accounts
      let top5Sum = 0;
      const accounts = largestAccounts.value.slice(0, 5);
      for (const account of accounts) {
        if (account.uiAmount) {
          top5Sum += account.uiAmount;
        }
      }

      const percentage = (top5Sum / supply) * 100;
      return { value: percentage, status: 'VALID' };
    } catch (err: any) {
      logger.error(`[ONCHAIN_VALIDATOR] Error checking bundled supply for ${mint}: ${err.message}`);
      return { value: -1, status: 'ERROR' };
    }
  }

  // `provider` se conserva en la firma (lo pasa el camino con presupuesto RPC)
  // aunque hoy la reputación del deployer se resuelve solo contra MongoDB.
  private async checkDeployerRisk(mint: string, provider: string): Promise<'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN'> {
    try {
      const token = await Token.findOne({ mint }).select('creator').lean();
      if (!token || !token.creator) return 'UNKNOWN';

      const wallet = await SmartWallet.findOne({ address: token.creator }).select('reputation').lean();
      if (!wallet) return 'LOW'; // Unknown creators are assumed low risk until proven blacklisted

      if (wallet.reputation === 'BLACKLISTED') return 'HIGH';

      return 'LOW';
    } catch (err: any) {
      logger.error(`[ONCHAIN_VALIDATOR] Error checking deployer risk for ${mint}: ${err.message}`);
      return 'UNKNOWN';
    }
  }
}

export const OnChainValidator = new OnChainValidatorService();
