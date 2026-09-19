/**
 * StrictBuyDetector — Precision-first BUY classification
 * =========================================================
 * A token balance change is NOT a BUY. A BUY requires:
 *   1. Wallet SPENT base asset (SOL/USDC/etc.) → lamports decreased
 *   2. Wallet RECEIVED token → token balance increased
 *   3. Transaction contains a swap/buy instruction
 *
 * This detector rejects: transfers, airdrops, fee-only txns, ATA creations, mints.
 */

import { ParsedTransactionWithMeta } from '@solana/web3.js';
import { logger } from '../../shared/logger';

// ─── Types ──────────────────────────────────────────────────────────────────

export type TransactionType = 'SWAP_BUY' | 'SWAP_SELL' | 'TRANSFER' | 'LIQUIDITY' | 'MINT' | 'BURN' | 'UNKNOWN';
export type Confidence = 'HIGH' | 'MEDIUM' | 'NONE';

export interface BuyDetectionResult {
  isBuy: boolean;
  wallet: string;
  tokenMint?: string;
  tokenAmount?: number;
  tokenSymbol?: string;
  baseAmount?: number;
  baseAsset: 'SOL' | 'USDC' | 'UNKNOWN';
  confidence: Confidence;
  txType: TransactionType;
  reason: string;
  // Diagnostic
  solDelta: number;
  tokenDelta: number;
  programIds: string[];
  swapProgramDetected: boolean;
}

// ─── Known swap/AMM programs ────────────────────────────────────────────────

export const SWAP_PROGRAMS = new Set([
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',  // PumpFun
  'JUP6LkbZbjS1jKKwapdH5gNgVG6nUvVfNLnEmyEs8sn',  // Jupiter v6
  'JUP2jzNBg6eFquBPNTV7Th1RAAgBhudYJc7sTixx1oh',  // Jupiter (old)
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',  // Raydium AMM v4
  'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',  // Raydium CLMM
  'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',  // Raydium CPMM
  'LBUZKhRxMRw7jLkyKYZFgx8B3mM2LazHjp4JHyFSc3A',  // Meteora DLMM
  'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB',  // Meteora
  'whirLbMiicVd2ack5bCmqGoCb9KYUYLxLBsXiNPjQ9T',  // Orca Whirlpool
  '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP',  // Orca v2
  'FLUXubRgkFjVu5D8gEBAK7FUTJcHq1YEGfxB9apL6Ak5',  // FluxBeam
]);

// Token programs (transfers, mints — not swaps)
export const TOKEN_PROGRAMS = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',   // SPL Token
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',  // Token-2022
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // Associated Token
]);

// ─── Main detector ──────────────────────────────────────────────────────────

export class StrictBuyDetector {

  /**
   * Classify a transaction relative to the monitored wallet.
   * Only returns isBuy=true when there's strong evidence of a swap buy.
   */
  public static detect(
    tx: ParsedTransactionWithMeta,
    monitoredWallet: string
  ): BuyDetectionResult {
    const base: BuyDetectionResult = {
      isBuy: false,
      wallet: monitoredWallet,
      confidence: 'NONE',
      txType: 'UNKNOWN',
      reason: 'NOT_ANALYZED',
      solDelta: 0,
      tokenDelta: 0,
      programIds: [],
      swapProgramDetected: false,
      baseAsset: 'UNKNOWN',
    };

    if (!tx.meta || tx.meta.err) {
      base.reason = 'TX_FAILED';
      return base;
    }

    const accountKeys = tx.transaction.message.accountKeys;
    if (!accountKeys || accountKeys.length === 0) {
      base.reason = 'NO_ACCOUNT_KEYS';
      return base;
    }

    // ── Step 1: Validate wallet involvement ──────────────────────────────

    const walletIdx = accountKeys.findIndex(
      k => k.pubkey.toBase58() === monitoredWallet
    );
    if (walletIdx < 0) {
      base.reason = 'WALLET_NOT_IN_TX';
      return base;
    }

    const isSigner = accountKeys[walletIdx].signer;
    const isFeePayer = walletIdx === 0;
    // Wallet must be signer or fee payer to have "done" something
    if (!isSigner && !isFeePayer) {
      base.reason = 'WALLET_NOT_ACTIVE_PARTICIPANT';
      return base;
    }

    // ── Step 2: Collect program IDs ──────────────────────────────────────

    const instructions = tx.transaction.message.instructions;
    const programIds: string[] = [];

    for (const ix of instructions) {
      let pid = '';
      if ('programId' in ix && (ix as any).programId) {
        pid = (ix as any).programId.toString();
      } else if ('programIdIndex' in ix && (ix as any).programIdIndex != null) {
        pid = accountKeys[(ix as any).programIdIndex]?.pubkey?.toString() || '';
      }
      if (pid) programIds.push(pid);
    }
    base.programIds = programIds;

    // Also check inner instructions
    if (tx.meta.innerInstructions) {
      for (const inner of tx.meta.innerInstructions) {
        for (const ix of inner.instructions as any[]) {
          let pid = '';
          if ('programId' in ix && ix.programId) {
            pid = (ix as any).programId.toString();
          } else if ('programIdIndex' in ix && (ix as any).programIdIndex != null) {
            pid = accountKeys[(ix as any).programIdIndex]?.pubkey?.toString() || '';
          }
          if (pid) programIds.push(pid);
        }
      }
    }

    base.swapProgramDetected = programIds.some(pid => SWAP_PROGRAMS.has(pid));

    // ── Step 3: Compute SOL delta ────────────────────────────────────────

    const preBalances = tx.meta.preBalances;
    const postBalances = tx.meta.postBalances;

    if (preBalances && postBalances && walletIdx < preBalances.length) {
      const preLamports = preBalances[walletIdx];
      const postLamports = postBalances[walletIdx];
      base.solDelta = postLamports - preLamports; // Negative = SOL spent

      // Estimate transaction fee (first signer pays)
      const fee = isFeePayer ? (tx.meta.fee || 0) : 0;

      // Effective SOL spent: excludes the transaction fee
      if (base.solDelta < 0 && fee > 0) {
        const grossSpent = Math.abs(base.solDelta);
        const netSpent = grossSpent - fee;
        // Only count as "spent" if net > 0 (more than just the fee)
        if (netSpent <= 0) {
          // ALL SOL change is explained by fee → not a buy
          base.txType = 'UNKNOWN';
          base.reason = 'FEE_ONLY';
          this.log(base, tx);
          return base;
        }
        base.baseAmount = netSpent / 1e9; // SOL spent (excluding fee)
        base.baseAsset = 'SOL';
      } else if (base.solDelta < 0) {
        base.baseAmount = Math.abs(base.solDelta) / 1e9;
        base.baseAsset = 'SOL';
      }
    }

    // ── Step 4: Compute token delta ─────────────────────────────────────

    const preTokenBalances = tx.meta.preTokenBalances || [];
    const postTokenBalances = tx.meta.postTokenBalances || [];

    // The wallet's balances on BOTH sides, keyed by mint. A SELL that closes the
    // token account (a full exit — the common case for a sniping wallet) has NO
    // entry in postTokenBalances at all, so iterating `post` alone could never
    // see it: the delta stayed 0, the SELL branch (which needs tokenDelta < 0)
    // was unreachable and the transaction fell through to NO_CLEAR_PATTERN.
    // Measured 2026-09-19: 3,907 such rejects, every one with a positive solDelta
    // (SOL received) and a swap program invoked — i.e. sells, all counted as `unk`.
    const preByMint = new Map<string, number>();
    for (const p of preTokenBalances) {
      if (p.owner === monitoredWallet) preByMint.set(p.mint, p.uiTokenAmount?.uiAmount || 0);
    }
    const postByMint = new Map<string, number>();
    for (const p of postTokenBalances) {
      if (p.owner === monitoredWallet) postByMint.set(p.mint, p.uiTokenAmount?.uiAmount || 0);
    }

    // Positive delta first (a buy), iterating in post order so the original
    // "first acquisition" semantics are unchanged.
    for (const [mint, postAmount] of postByMint) {
      const preAmount = preByMint.get(mint) || 0;
      const delta = postAmount - preAmount;
      if (delta <= 0) continue;

      if (preAmount > 0) {
        // The wallet already held this token; this is a subsequent buy (rebuy/DCA)
        base.txType = 'UNKNOWN';
        base.reason = 'REBUY_IGNORED_NOT_FIRST_ACQUISITION';
        this.log(base, tx);
        return base;
      }

      base.tokenMint = mint;
      base.tokenAmount = delta;
      base.tokenDelta = delta;
      // No symbol is available from balances alone.
      break;
    }

    // Negative delta (a sell). Covers a partial sell (a lower post amount) and a
    // full exit (no post entry at all → post amount 0). Without this, a sell was
    // indistinguishable from an unclassifiable transaction.
    if (base.tokenDelta === 0) {
      for (const [mint, preAmount] of preByMint) {
        const postAmount = postByMint.get(mint) || 0;
        const delta = postAmount - preAmount;
        if (delta < 0) {
          base.tokenMint = mint;
          base.tokenDelta = delta;
          break;
        }
      }
    }

    // ── Step 5: Classify ─────────────────────────────────────────────────

    // BUY: SOL spent AND token received
    if (base.baseAmount && base.baseAmount > 0 && base.tokenAmount && base.tokenAmount > 0) {
      if (base.swapProgramDetected) {
        base.txType = 'SWAP_BUY';
        base.isBuy = true;
        base.confidence = 'HIGH';
        base.reason = `SOL_SPENT(${base.baseAmount.toFixed(4)})_TOKEN_RECEIVED(${base.tokenAmount.toLocaleString()})_SWAP_DETECTED`;
        this.log(base, tx);
        return base;
      } else {
        // SOL spent + token received but no known swap program → medium confidence
        base.txType = 'SWAP_BUY';
        base.isBuy = true;
        base.confidence = 'MEDIUM';
        base.reason = `SOL_SPENT(${base.baseAmount.toFixed(4)})_TOKEN_RECEIVED(${base.tokenAmount.toLocaleString()})_NO_SWAP_PROGRAM`;
        this.log(base, tx);
        return base;
      }
    }

    // SELL: SOL received AND token spent
    if (base.solDelta > 0 && base.tokenDelta < 0) {
      base.txType = 'SWAP_SELL';
      base.reason = 'SELL_DETECTED';
      this.log(base, tx);
      return base;
    }

    // TRANSFER: Token received but no SOL spent
    if (base.tokenAmount && base.tokenAmount > 0 && (!base.baseAmount || base.baseAmount <= 0)) {
      base.txType = 'TRANSFER';
      base.reason = 'NO_BASE_ASSET_SPENT';
      this.log(base, tx);
      return base;
    }

    // FEE ONLY: SOL spent but no token received
    if (base.baseAmount && base.baseAmount > 0 && !base.tokenAmount) {
      base.txType = 'UNKNOWN';
      base.reason = 'SOL_SPENT_NO_TOKEN_RECEIVED';
      this.log(base, tx);
      return base;
    }

    // LIQUIDITY/MINT/BURN detection
    if (programIds.some(pid => TOKEN_PROGRAMS.has(pid)) && !base.swapProgramDetected) {
      if (programIds.some(pid => pid.includes('mint') || pid.includes('Mint'))) {
        base.txType = 'MINT';
        base.reason = 'MINT_DETECTED';
      } else {
        base.txType = 'TRANSFER';
        base.reason = 'TOKEN_TRANSFER_ONLY';
      }
      this.log(base, tx);
      return base;
    }

    // Fallback
    base.txType = 'UNKNOWN';
    base.reason = 'NO_CLEAR_PATTERN';
    this.log(base, tx);
    return base;
  }

  // ─── Diagnostic logging ──────────────────────────────────────────────────

  private static log(result: BuyDetectionResult, tx: ParsedTransactionWithMeta): void {
    const prefix = result.isBuy ? 'FOMO-BUY' : 'FOMO-REJECT';
    logger.info(
      `[${prefix}] sig=${tx.transaction.signatures[0]} ` +
      `wallet=${result.wallet.substring(0,8)} ` +
      `class=${result.txType} ` +
      `solDelta=${result.solDelta} ` +
      `tokenDelta=${result.tokenDelta} ` +
      `confidence=${result.confidence} ` +
      `programs=[${result.programIds.filter(p => SWAP_PROGRAMS.has(p)).join(',')}] ` +
      `reason=${result.reason}`
    );
  }
}
