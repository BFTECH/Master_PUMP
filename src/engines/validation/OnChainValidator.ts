import { logger } from '../../shared/logger';
import { OpportunitySnapshot } from '../smartMoney/ConvergenceDetector';
import { RPCBudgetGuard } from '../../providers/RPCBudgetGuard';
import { SupplyResolver } from '../../providers/SupplyResolver';
import { SignalEngine } from '../SignalEngine';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { PublicKey } from '@solana/web3.js';
import Token from '../../models/Token';
import SmartWallet from '../../models/SmartWallet';

/**
 * Threshold of the bundled-supply rule (AGENTS.md §5: `bundledSupply <= 80%`).
 *
 * NOT CALIBRATED on real holders yet. Until 2026-09-19 the bonding-curve vault
 * was counted as a holder, so the rule tripped for essentially every early token
 * and never measured anything about the actual buyers. With the vault excluded
 * (denominator still = TOTAL supply) a sniper bundle holding 30-40% of a
 * pre-graduation token passes this ceiling. The gate now logs the measured
 * percentage on every verdict — re-tune this value from that data, do not read
 * 80% as validated.
 */
export const BUNDLED_SUPPLY_MAX_PCT = 80;
/** How many of the largest holders the rule sums. */
export const BUNDLED_TOP_N = 5;

/**
 * Off-chain facts that make the safety gate cheaper and CORRECT. All optional:
 * without them the gate behaves as before (minus the bug described below).
 */
export interface SafetyContext {
  /** Deployer wallet (pump.fun `creator`). */
  creator?: string;
  /** UI total supply; skips SupplyResolver when present. */
  totalSupply?: number;
  /** Token accounts owned by the protocol (bonding-curve vault) — never a holder. */
  protocolTokenAccounts?: string[];
  /** Owners of protocol vaults (bonding curve PDA, PumpSwap/Raydium pool). */
  protocolOwners?: string[];
  // KNOWN GAP: both lists come from the pump.fun API. For tokens whose intel
  // came from DexScreener only (Raydium/Meteora-native launches) the pool vault
  // is still counted as a holder and the token is dropped as before.
}

export interface SafetyVerdict {
  safe: boolean;
  /** Human-readable reason, logged by the caller on BOTH outcomes. */
  reason: string;
  deployerRisk: 'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN';
  bundled: { value: number; status: 'VALID' | 'UNKNOWN' | 'ERROR'; excluded: number };
}

export interface LargestAccount {
  address: string;
  uiAmount: number | null;
  /** Wallet that owns the token account; resolved lazily (extra RPC). */
  owner?: string;
}

/**
 * Share of `supply` held by the top-N holders, EXCLUDING protocol vaults.
 *
 * Pure and exported so the rule is testable without RPC. Excluding the vaults
 * is the whole point: the pump.fun bonding curve holds 99%+ of a fresh token
 * and is not a holder — counting it made "top-5 > 80%" true for essentially
 * every early token and the gate dropped 61 of 73 (2026-09-19). Exclusion is
 * by token-account address (`protocolTokenAccounts`) and, when the owner is
 * known, by owner (`protocolOwners`). The denominator stays the TOTAL supply,
 * as the rule was written and calibrated.
 */
export function computeBundledSupplyPct(
  accounts: LargestAccount[],
  supply: number,
  ctx: Pick<SafetyContext, 'protocolTokenAccounts' | 'protocolOwners'> = {}
): { pct: number; excluded: number; considered: LargestAccount[] } {
  const excludedAccounts = new Set(ctx.protocolTokenAccounts || []);
  const excludedOwners = new Set(ctx.protocolOwners || []);
  let excluded = 0;
  const holders = accounts.filter((a) => {
    const isProtocol = excludedAccounts.has(a.address) || (!!a.owner && excludedOwners.has(a.owner));
    if (isProtocol) excluded++;
    return !isProtocol;
  });
  const considered = holders.slice(0, BUNDLED_TOP_N);
  const sum = considered.reduce((s, a) => s + (a.uiAmount || 0), 0);
  const pct = supply > 0 ? (sum / supply) * 100 : 0;
  return { pct, excluded, considered };
}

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
      const bundledSupply = await this.checkBundledSupply(snapshot.mint, {});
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
   * Veredicto crítico de seguridad para un mint como booleano: supply bundlado
   * + riesgo del deployer. `false` solo con evidencia positiva de peligro;
   * UNKNOWN no bloquea, porque la ausencia de dato no es prueba de riesgo.
   *
   * Envoltorio fino de `assessCriticalSafety` (que es lo que usa el detector de
   * convergencia, porque necesita la RAZÓN para el log). Se conserva como API
   * pública de una sola fuente: antes el detector llamaba a los métodos privados
   * vía `as any`, y un rename los convertía en un TypeError que el `catch` se
   * tragaba devolviendo "seguro" — la compuerta quedaba desactivada en silencio.
   */
  public async isCriticallySafe(mint: string, provider: string = 'helius', ctx: SafetyContext = {}): Promise<boolean> {
    return (await this.assessCriticalSafety(mint, ctx, provider)).safe;
  }

  /**
   * Same rule as `isCriticallySafe`, but returns WHY — so a drop can be logged
   * with the measured percentage instead of a generic "Malicious/Honeypot".
   * The `ctx` (pump.fun facts the convergence pipeline already fetched) is what
   * lets the rule exclude protocol vaults and check the real deployer.
   */
  public async assessCriticalSafety(mint: string, ctx: SafetyContext = {}, provider: string = 'helius'): Promise<SafetyVerdict> {
    const bundled = await this.checkBundledSupply(mint, ctx);
    const deployerRisk = await this.checkDeployerRisk(mint, provider, ctx);
    const bundledTooHigh = bundled.status === 'VALID' && bundled.value > BUNDLED_SUPPLY_MAX_PCT;
    const safe = !(deployerRisk === 'HIGH' || bundledTooHigh);

    const bundledStr = bundled.status === 'VALID'
      ? `top-${BUNDLED_TOP_N} holders ${bundled.value.toFixed(1)}% of supply` +
        (bundled.excluded > 0 ? ` (${bundled.excluded} protocol vault${bundled.excluded === 1 ? '' : 's'} excluded)` : '')
      : `bundled supply ${bundled.status}`;
    const reason = safe
      ? `${bundledStr}; deployer ${deployerRisk}`
      : deployerRisk === 'HIGH'
        ? `deployer BLACKLISTED (${ctx.creator || 'creator from Token collection'}); ${bundledStr}`
        : `${bundledStr} > ${BUNDLED_SUPPLY_MAX_PCT}% ceiling; deployer ${deployerRisk}`;

    return { safe, reason, deployerRisk, bundled };
  }

  private async checkBundledSupply(
    mint: string,
    ctx: SafetyContext
  ): Promise<{ value: number; status: 'VALID' | 'UNKNOWN' | 'ERROR'; excluded: number }> {
    try {
      const supply = (ctx.totalSupply && ctx.totalSupply > 0)
        ? ctx.totalSupply
        : await SupplyResolver.resolveSupply(mint);
      if (!supply || supply <= 0) return { value: -1, status: 'UNKNOWN', excluded: 0 };

      const largestAccounts = await RpcPoolManager.executeWithTierFallback('analysis', async (connection) => {
        return await connection.getTokenLargestAccounts(new PublicKey(mint));
      });

      if (!largestAccounts || !largestAccounts.value) {
        return { value: -1, status: 'UNKNOWN', excluded: 0 };
      }

      let accounts: LargestAccount[] = largestAccounts.value.map((a) => ({
        address: a.address.toBase58(),
        uiAmount: a.uiAmount,
      }));

      // Pass 1: exclude protocol vaults by token-account ADDRESS (no extra RPC).
      let result = computeBundledSupplyPct(accounts, supply, ctx);

      // Pass 2 (only when it matters): the rule still trips AND we know the
      // protocol OWNERS (e.g. a graduated token whose PumpSwap/Raydium vault is
      // the top holder). Resolve the owners of the accounts being counted with
      // ONE call and exclude the protocol-owned ones. Bounded on purpose: a
      // fresh pre-graduation token never reaches this branch after pass 1.
      // Only the counted top-N get their owner resolved; if one is excluded the
      // recount may pull in account N+1 without owner data — a second protocol
      // vault in that slot is not excluded (accepted: one call, not a loop).
      if (result.pct > BUNDLED_SUPPLY_MAX_PCT && (ctx.protocolOwners?.length ?? 0) > 0) {
        const wanted = result.considered.map((a) => a.address);
        const owners = await this.resolveTokenAccountOwners(wanted);
        if (owners) {
          accounts = accounts.map((a) => ({ ...a, owner: owners.get(a.address) ?? a.owner }));
          result = computeBundledSupplyPct(accounts, supply, ctx);
        }
      }

      return { value: result.pct, status: 'VALID', excluded: result.excluded };
    } catch (err: any) {
      logger.error(`[ONCHAIN_VALIDATOR] Error checking bundled supply for ${mint}: ${err.message}`);
      return { value: -1, status: 'ERROR', excluded: 0 };
    }
  }

  /**
   * Owner wallet of each SPL token account, via one getMultipleParsedAccounts.
   * Returns null on failure so the caller keeps the pass-1 result (fail-open on
   * the exclusion, never on the rule itself).
   */
  private async resolveTokenAccountOwners(addresses: string[]): Promise<Map<string, string> | null> {
    if (addresses.length === 0) return new Map();
    try {
      const infos = await RpcPoolManager.executeWithTierFallback('analysis', async (connection) => {
        return await connection.getMultipleParsedAccounts(addresses.map((a) => new PublicKey(a)));
      });
      const owners = new Map<string, string>();
      infos.value.forEach((info, i) => {
        const data: any = info?.data;
        const owner = data && typeof data === 'object' && 'parsed' in data ? data.parsed?.info?.owner : undefined;
        if (typeof owner === 'string') owners.set(addresses[i], owner);
      });
      return owners;
    } catch (err: any) {
      logger.warn(`[ONCHAIN_VALIDATOR] Could not resolve token-account owners: ${err.message}`);
      return null;
    }
  }

  // `provider` se conserva en la firma (lo pasa el camino con presupuesto RPC)
  // aunque hoy la reputación del deployer se resuelve solo contra MongoDB.
  //
  // El creador viene de `ctx.creator` (pump.fun) cuando existe: la colección
  // `Token` la poblaba la ingestión retirada y para mints nuevos está vacía, así
  // que sin el contexto este chequeo devolvía UNKNOWN siempre (inerte).
  private async checkDeployerRisk(mint: string, provider: string, ctx: SafetyContext = {}): Promise<'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN'> {
    try {
      let creator = ctx.creator;
      if (!creator) {
        const token = await Token.findOne({ mint }).select('creator').lean();
        creator = token?.creator || undefined;
      }
      if (!creator) return 'UNKNOWN';

      const wallet = await SmartWallet.findOne({ address: creator }).select('reputation').lean();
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
