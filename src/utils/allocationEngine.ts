import { LAMPORTS_PER_SOL } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, getAccount } from '@solana/spl-token';
import { Connection, PublicKey } from '@solana/web3.js';
import WalletModel from '../models/Wallet';

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
/** Minimum SOL per buy to produce a valid Jupiter swap (avoid dust/failed quotes) */
export const MIN_BUY_SOL = 0.005;

/** Minimum SOL to keep in wallet as gas buffer for the swap transaction itself */
const GAS_BUFFER_SOL = 0.003;

/** Approximate ATA rent cost on Solana mainnet (~0.00204 SOL) */
const ATA_RENT_SOL = 0.00204;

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
  requiredReserveSol: number; // gas + optional ATA rent
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

/**
 * Bounded Soft Decay weights: e^(-i * decay) but with a floor at 0.1 to
 * prevent tails from falling below the minimum buy amount after normalization.
 * Solves the "exponential concentration" problem described in the design review.
 */
function softDecayWeights(count: number): number[] {
  const DECAY = 0.15; // gentle slope — avoids front-loading
  const weights = Array.from({ length: count }, (_, i) =>
    Math.max(Math.exp(-i * DECAY), 0.1)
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
 * Workflow:
 *  1. Load all non-retired sub-wallets from MongoDB
 *  2. Check on-chain ATA existence for the target token
 *  3. Compute the required reserve for each wallet (gas + optional ATA rent)
 *  4. PRUNE wallets that cannot afford their reserve + MIN_BUY_SOL
 *  5. Limit to maxWallets
 *  6. Compute normalised distribution weights on the PRUNED set (post-prune!)
 *  7. Assign budgets, apply jitter, clamp to MIN_BUY_SOL
 *  8. Return the final allocation list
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

  // ── Step 2 & 3: ATA check + reserve calculation ──────────────────────────
  const eligible: EligibleWallet[] = [];

  for (const w of subs) {
    const solBalanceSol = parseFloat(w.solBalance || '0') / LAMPORTS_PER_SOL;

    // Check if wallet has an existing ATA for this token
    let hasAta = false;
    try {
      const ata = getAssociatedTokenAddressSync(mint, new PublicKey(w.address));
      const info = await rpc.getAccountInfo(ata);
      hasAta = info !== null;
    } catch {
      hasAta = false;
    }

    const requiredReserveSol = GAS_BUFFER_SOL + (hasAta ? 0 : ATA_RENT_SOL);

    // ── Step 4: Prune ──────────────────────────────────────────────────────
    // Wallet must afford at least MIN_BUY_SOL plus all reserves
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

  // ── Step 5: Cap to maxWallets ─────────────────────────────────────────────
  // Shuffle first so we don't always pick the same wallets
  const shuffled = eligible.sort(() => Math.random() - 0.5).slice(0, maxWallets);

  // ── Step 6: Compute weights on the PRUNED set ─────────────────────────────
  const count = shuffled.length;
  let weights: number[];
  switch (profile) {
    case 'exponential': weights = softDecayWeights(count); break;
    case 'random':      weights = randomWeights(count);    break;
    default:            weights = uniformWeights(count);   break;
  }

  // ── Step 7: Assign budgets ─────────────────────────────────────────────────
  const allocations: WalletAllocation[] = [];

  for (let i = 0; i < count; i++) {
    const w = shuffled[i];
    let rawAmount = totalBudgetSol * weights[i];
    rawAmount = applyJitter(rawAmount);

    // Clamp: cannot buy more than available (minus reserve), cannot buy less than minimum
    const maxAffordable = w.solBalanceSol - w.requiredReserveSol;
    const clamped = Math.min(rawAmount, maxAffordable);

    if (clamped < MIN_BUY_SOL) continue; // Cannot meet minimum — skip silently

    allocations.push({
      walletId: w.walletId,
      walletAddress: w.address,
      encryptedPrivateKey: w.encryptedPrivateKey,
      amountSol: clamped,
      requiresAtaCreation: !w.hasAta,
    });
  }

  if (allocations.length === 0) {
    throw new Error(
      `Tras aplicar el perfil "${profile}", ninguna wallet alcanza el mínimo de ${MIN_BUY_SOL} SOL por compra.`
    );
  }

  return allocations;
}
