import { LAMPORTS_PER_SOL } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { Connection, PublicKey } from '@solana/web3.js';
import WalletModel from '../models/Wallet';
import { enqueueRpcRequest } from './rpcHealth';
import { getTokenProgramId } from './tokenUtils';

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
/** Minimum SOL per buy to produce a valid Jupiter swap (avoid dust/failed quotes)
 *  Pump.fun bonding curve accepts very small buys, but Jupiter needs a floor. */
export const MIN_BUY_SOL = 0.005;

/** Minimum SOL to keep in wallet as gas buffer:
 *  - Base tx fee: ~0.000005 SOL
 *  - Priority fee cap: up to 0.003 SOL (conservative)
 *  - ATA creation buffer: ~0.00204 SOL
 *  - Safety margin: ~0.002 SOL
 *  Total: ~0.008 SOL to safely cover all on-chain costs */
const GAS_BUFFER_SOL = 0.008;

/** Approximate ATA rent cost on Solana mainnet (~0.00204 SOL) */
const ATA_RENT_SOL = 0.00204;

/** Batch size for getMultipleAccountsInfo (safe for public RPCs) */
const BATCH_SIZE = 25;

// ─── TYPES ────────────────────────────────────────────────────────────────────
export interface WalletAllocation {
  walletId: string;
  walletAddress: string;
  encryptedPrivateKey: string;
  amountSol: number;
  requiresAtaCreation: boolean;
}

export type DistributionProfile = 'uniform' | 'exponential' | 'random';

interface EligibleWallet {
  walletId: string;
  address: string;
  encryptedPrivateKey: string;
  solBalanceSol: number;
  hasAta: boolean;
  requiredReserveSol: number;
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Bounded Soft Decay weights: e^(-i * decay) but with a floor at 0.05.
 * Pump.fun Bonding Curve Strategy: Steeper decay (0.25) ensures the first
 * wallets get significantly more budget. Since they buy at the lowest curve
 * price, this maximizes total token acquisition across the session.
 */
function softDecayWeights(count: number): number[] {
  const DECAY = 0.25;
  const weights = Array.from({ length: count }, (_, i) =>
    Math.max(Math.exp(-i * DECAY), 0.05)
  );
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map(w => w / sum);
}

function uniformWeights(count: number): number[] {
  return Array(count).fill(1 / count);
}

function randomWeights(count: number): number[] {
  const raw = Array.from({ length: count }, () => Math.random() + 0.1);
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map(w => w / sum);
}

/** Applies ±4% jitter to each allocation to obfuscate bot fingerprint */
function applyJitter(sol: number): number {
  const factor = 0.96 + Math.random() * 0.08;
  return sol * factor;
}

// ─── MAIN FUNCTION ────────────────────────────────────────────────────────────

/**
 * Allocates the total SOL budget across eligible sub-wallets.
 *
 * BUG-A1 FIX: ATA checks are now batched in groups of 25 via enqueueRpcRequest,
 *             avoiding per-wallet individual RPC calls that caused 429 floods.
 * BUG-A2 FIX: SOL balances are refreshed on-chain before allocation, preventing
 *             stale DB values from causing swap failures at execution time.
 */
export async function computeAllocations(
  rpc: Connection,
  tokenMintAddress: string,
  totalBudgetSol: number,
  maxWallets: number,
  profile: DistributionProfile
): Promise<WalletAllocation[]> {

  // ── Step 1: Load candidates ───────────────────────────────────────────────
  const subs = await WalletModel.find({ type: 'sub', retired: { $ne: true } }).lean();
  if (subs.length === 0) throw new Error('No hay sub-wallets disponibles.');

  const mint = new PublicKey(tokenMintAddress);
  const tokenProgramId = await getTokenProgramId(rpc, mint);
  const walletPubkeys = subs.map(w => new PublicKey(w.address));
  const ataPubkeys    = walletPubkeys.map(pk => getAssociatedTokenAddressSync(mint, pk, true, tokenProgramId));

  // ── Step 2 (BUG-A1 FIX): Batch ATA + SOL balance check ──────────────────
  // Build a combined array: [wallet0, ata0, wallet1, ata1, ...] per batch
  // We send BOTH the wallet account (for lamports) and the ATA (to check existence)
  // in a single getMultipleAccountsInfo call, halving our RPC consumption.
  const walletChunks = chunkArray(walletPubkeys, BATCH_SIZE);
  const ataChunks    = chunkArray(ataPubkeys, BATCH_SIZE);

  // Maps indexed by position in subs[]
  const solBalancesOnChain: number[] = new Array(subs.length).fill(0);
  const ataExists: boolean[] = new Array(subs.length).fill(false);

  for (let ci = 0; ci < walletChunks.length; ci++) {
    const wChunk = walletChunks[ci];
    const aChunk = ataChunks[ci];
    // Interleave: [w0, a0, w1, a1, ...]
    const combined: PublicKey[] = [];
    for (let j = 0; j < wChunk.length; j++) {
      combined.push(wChunk[j]);
      combined.push(aChunk[j]);
    }

    let infos: (import('@solana/web3.js').AccountInfo<Buffer> | null)[] = [];
    try {
      infos = await enqueueRpcRequest(() => rpc.getMultipleAccountsInfo(combined), 'high');
    } catch {
      // Soft fail — keep stale DB values for this batch
    }

    for (let j = 0; j < wChunk.length; j++) {
      const globalIdx = ci * BATCH_SIZE + j;
      const walletInfo = infos[j * 2]     ?? null;
      const ataInfo    = infos[j * 2 + 1] ?? null;

      // BUG-A2 FIX: Use live on-chain lamports instead of stale DB value
      solBalancesOnChain[globalIdx] = walletInfo ? walletInfo.lamports : 0;
      ataExists[globalIdx] = ataInfo !== null;
    }
  }

  // ── Step 3: Build eligible list using LIVE balances ──────────────────────
  const eligible: EligibleWallet[] = [];

  for (let i = 0; i < subs.length; i++) {
    const w = subs[i];
    const solBalanceSol = solBalancesOnChain[i] / LAMPORTS_PER_SOL;
    const hasAta = ataExists[i];
    const requiredReserveSol = GAS_BUFFER_SOL + (hasAta ? 0 : ATA_RENT_SOL);

    if (solBalanceSol >= MIN_BUY_SOL + requiredReserveSol) {
      eligible.push({
        walletId: w._id.toString(),
        address: w.address,
        encryptedPrivateKey: w.privateKey,
        solBalanceSol,
        hasAta,
        requiredReserveSol,
      });
    }
  }

  if (eligible.length === 0) {
    throw new Error(
      `Ninguna sub-wallet tiene fondos suficientes para comprar.\n` +
      `Mínimo requerido por wallet: ${(MIN_BUY_SOL + GAS_BUFFER_SOL + ATA_RENT_SOL).toFixed(5)} SOL`
    );
  }

  // ── Step 4: Cap to maxWallets ─────────────────────────────────────────────
  // BUG-14 FIX: Use Fisher-Yates shuffle for uniform distribution
  // (sort(() => Math.random() - 0.5) produces biased results)
  for (let i = eligible.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [eligible[i], eligible[j]] = [eligible[j], eligible[i]];
  }
  const shuffled = eligible.slice(0, maxWallets);

  // ── Step 5: Compute weights on the PRUNED set ─────────────────────────────
  const count = shuffled.length;
  let weights: number[];
  switch (profile) {
    case 'exponential': weights = softDecayWeights(count); break;
    case 'random':      weights = randomWeights(count);    break;
    default:            weights = uniformWeights(count);   break;
  }

  // ── Step 6: Assign budgets ─────────────────────────────────────────────────
  const allocations: WalletAllocation[] = [];
  let totalAssigned = 0;

  for (let i = 0; i < count; i++) {
    const w = shuffled[i];
    let rawAmount = totalBudgetSol * weights[i];
    rawAmount = applyJitter(rawAmount);

    const maxAffordable = w.solBalanceSol - w.requiredReserveSol;
    const clamped = Math.min(rawAmount, maxAffordable);

    if (clamped < MIN_BUY_SOL) continue;

    allocations.push({
      walletId: w.walletId,
      walletAddress: w.address,
      encryptedPrivateKey: w.encryptedPrivateKey,
      amountSol: clamped,
      requiresAtaCreation: !w.hasAta,
    });
    totalAssigned += clamped;
  }

  if (allocations.length === 0) {
    throw new Error(
      `Tras aplicar el perfil "${profile}", ninguna wallet alcanza el mínimo de ${MIN_BUY_SOL} SOL por compra.`
    );
  }

  // Pump.fun Bonding Curve Optimization:
  // Sort allocations by amountSol DESCENDING.
  // The wave scheduler processes them in order, so the wallet with the
  // LARGEST budget buys first (at the cheapest bonding curve price).
  // Each subsequent wallet pays progressively more, but buys less SOL.
  allocations.sort((a, b) => b.amountSol - a.amountSol);

  // BUG-C3 FIX: Warn if clamping caused significant budget loss
  const budgetDiff = totalBudgetSol - totalAssigned;
  if (budgetDiff / totalBudgetSol > 0.05) {
    console.warn(
      `[AllocationEngine] ⚠️ Presupuesto solicitado: ${totalBudgetSol.toFixed(4)} SOL. ` +
      `Asignado real: ${totalAssigned.toFixed(4)} SOL (${((budgetDiff / totalBudgetSol) * 100).toFixed(1)}% no invertible por saldos insuficientes).`
    );
  }

  return allocations;
}
