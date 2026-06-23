import {
  Connection,
  Keypair,
  PublicKey,
  VersionedTransaction,
  Transaction,
  LAMPORTS_PER_SOL,
  SendTransactionError,
} from '@solana/web3.js';
import bs58 from 'bs58';
import mongoose from 'mongoose';
import { decryptWalletKey } from '../models/Wallet';
import DistributedEntrySession, { DistributionProfile } from '../models/DistributedEntrySession';
import DistributedEntryAllocation from '../models/DistributedEntryAllocation';
import { ExecutionRiskEngine } from './executionRiskEngine';
import { computeAllocations, WalletAllocation } from './allocationEngine';
import { buildWaves, estimateDuration } from './waveScheduler';
import {
  acquireExecutionSlot,
  report429,
  isRpcHealthy,
  getSharedBlockhash,
} from './rpcHealth';
import { globalRpcBucket } from './rpcRateLimiter';

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
const JUPITER_QUOTE_URL = process.env.JUPITER_QUOTE_URL || 'https://api.jup.ag/swap/v1/quote';
const JUPITER_SWAP_URL  = process.env.JUPITER_SWAP_URL || 'https://api.jup.ag/swap/v1/swap';

/**
 * Pump.fun Bonding Curve Tolerances:
 * Bonding curves have inherently higher price impact than AMM liquidity pools.
 * A $5 buy on a freshly-launched Pump.fun token can move the price 10-25%.
 * We set a generous per-tx cap and track CUMULATIVE impact across the session.
 */

/** Maximum price impact % per INDIVIDUAL transaction */
const MAX_PRICE_IMPACT_PCT = 15.0;

/** Maximum CUMULATIVE price impact % across ALL waves in a session.
 *  If the sum of all individual impacts exceeds this, abort remaining waves.
 *  Protects against buying into our own price inflation spiral. */
const MAX_CUMULATIVE_IMPACT_PCT = 35.0;

/** Slippage tolerance in basis points.
 *  Pump.fun bonding curves move fast — 3% slippage is standard. */
const SLIPPAGE_BPS = 300;

/** Max swap retries per wallet */
const MAX_RETRIES = 2;

// ─── TYPES ────────────────────────────────────────────────────────────────────
export interface EntryEngineOptions {
  rpc: Connection;
  tokenMintAddress: string;
  totalBudgetSol: number;
  maxWallets: number;
  distributionProfile: DistributionProfile;
  dryRun: boolean;
  /** Called after every individual tx attempt with a progress update string */
  onProgress: (msg: string) => Promise<void>;
}

export interface EntryEngineResult {
  sessionId: string;
  totalSuccess: number;
  totalFailed: number;
  totalSolSpent: number;
  totalTokensBought: number;
  elapsedMs: number;
  failures: { walletAddress: string; error: string }[];
}

// ─── JUPITER HELPERS ──────────────────────────────────────────────────────────

interface JupiterQuote {
  outAmount: string;
  priceImpactPct: string;
  routePlan: unknown[];
  [key: string]: unknown;
}

// Global throttle to respect Jupiter unauthenticated rate limits on shared VPS IPs.
// Paid/custom endpoints (if custom JUPITER_QUOTE_URL or JUPITER_API_KEY is defined) do not throttle.
let lastJupiterCall = 0;
let jupiterRateLimitedUntil = 0;
let jupiterPromiseChain = Promise.resolve();

async function throttleJupiter(): Promise<void> {
  if (process.env.JUPITER_API_KEY || JUPITER_QUOTE_URL !== 'https://api.jup.ag/swap/v1/quote') {
    return; // paid or custom endpoints have their own high limits
  }

  // Chain the request to ensure strict sequential execution and thread-safety
  const nextPromise = jupiterPromiseChain.then(async () => {
    // 1. Respect global cooldown if rate limited recently
    const cooldownRemaining = jupiterRateLimitedUntil - Date.now();
    if (cooldownRemaining > 0) {
      await new Promise(resolve => setTimeout(resolve, cooldownRemaining));
    }

    // 2. Ensure minimum interval of 2 seconds between successive requests
    const now = Date.now();
    const timeSinceLastCall = now - lastJupiterCall;
    const minimumInterval = 2000; // 2 seconds between Jupiter API calls is very safe for unauthenticated endpoints
    if (timeSinceLastCall < minimumInterval) {
      const delay = minimumInterval - timeSinceLastCall;
      await new Promise(resolve => setTimeout(resolve, delay));
    }

    lastJupiterCall = Date.now();
  }).catch(() => {
    // Prevent chain from breaking
    lastJupiterCall = Date.now();
  });

  jupiterPromiseChain = nextPromise;
  await nextPromise;
}

/**
 * Fetches a fresh Jupiter v6 quote immediately before executing each wave.
 * This is the "liquidity-aware" approach: we re-quote so the current bonding
 * curve / pool state is reflected, not a stale price from the session start.
 */
async function fetchQuote(
  inputMintAddress: string, // SOL mint
  outputMintAddress: string,
  lamports: number
): Promise<JupiterQuote> {
  await throttleJupiter();

  const url =
    `${JUPITER_QUOTE_URL}` +
    `?inputMint=${inputMintAddress}` +
    `&outputMint=${outputMintAddress}` +
    `&amount=${lamports}` +
    `&slippageBps=${SLIPPAGE_BPS}`;

  try {
    const headers: Record<string, string> = {};
    if (process.env.JUPITER_API_KEY) {
      headers['x-api-key'] = process.env.JUPITER_API_KEY;
    }

    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (res.status === 429) {
        jupiterRateLimitedUntil = Date.now() + 15000; // 15 seconds global cooldown
      }
      throw new Error(`HTTP ${res.status}: ${errText || res.statusText}`);
    }
    const data = await res.json() as JupiterQuote;
    if (!data.routePlan || data.routePlan.length === 0) {
      throw new Error('No liquidity route found on Jupiter. The token may still be on pump.fun and hasn\'t migrated to Raydium.');
    }
    return data;
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Jupiter Quote failed: ${errMsg}`);
  }
}

/**
 * Requests the swap transaction from Jupiter for a specific wallet.
 * Returns the base64-encoded transaction.
 */
async function fetchSwapTransaction(
  quote: JupiterQuote,
  userPublicKey: string,
  maxLamports: number,
  priorityLevel: string
): Promise<string> {
  await throttleJupiter();

  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (process.env.JUPITER_API_KEY) {
      headers['x-api-key'] = process.env.JUPITER_API_KEY;
    }

    const res = await fetch(JUPITER_SWAP_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey,
        wrapAndUnwrapSol: true,
        prioritizationFeeLamports: {
          priorityLevelWithMaxLamports: { maxLamports, priorityLevel },
        },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (res.status === 429) {
        jupiterRateLimitedUntil = Date.now() + 15000; // 15 seconds global cooldown
      }
      throw new Error(`HTTP ${res.status}: ${errText || res.statusText}`);
    }
    const data = await res.json() as { swapTransaction?: string; error?: string };
    if (data.error) {
      throw new Error(data.error);
    }
    if (!data.swapTransaction) {
      throw new Error('No swapTransaction returned by Jupiter Swap API');
    }
    return data.swapTransaction;
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Jupiter Swap failed: ${errMsg}`);
  }
}

/**
 * Polls the network to confirm a transaction without relying on websocket subscriptions.
 * Useful for public RPCs or endpoints that don't support `signatureSubscribe`.
 */
async function confirmTransactionPoll(
  connection: Connection,
  signature: string,
  lastValidBlockHeight: number,
  commitment: import('@solana/web3.js').Commitment = 'confirmed'
): Promise<void> {
  const start = Date.now();
  const timeout = 60000; // 60s max polling
  while (Date.now() - start < timeout) {
    try {
      await globalRpcBucket.acquire(1);
      const currentBlockHeight = await connection.getBlockHeight(commitment);
      if (currentBlockHeight > lastValidBlockHeight) {
        throw new Error('Blockhash expired');
      }
    } catch (_) { }

    try {
      await globalRpcBucket.acquire(1);
      const statuses = await connection.getSignatureStatuses([signature]);
      const status = statuses?.value?.[0];
      if (status) {
        if (status.err) {
          throw new Error(`Transaction failed on-chain: ${JSON.stringify(status.err)}`);
        }
        if (status.confirmationStatus === commitment || status.confirmationStatus === 'finalized') {
          return;
        }
      }
    } catch (err: any) {
      if (err.message?.includes('failed on-chain') || err.message?.includes('expired')) {
        throw err;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`Transaction confirmation timeout for signature ${signature}`);
}

// ─── SINGLE WALLET EXECUTOR ───────────────────────────────────────────────────

/**
 * Executes one swap for a single wallet.
 * Re-fetches a fresh quote (liquidity-aware) right before signing.
 */
async function executeSwapForWallet(
  rpc: Connection,
  allocation: WalletAllocation,
  tokenMintAddress: string,
  dryRun: boolean
): Promise<{ success: boolean; sig?: string; tokensBought?: number; priceImpactPct?: number; error?: string }> {
  const SOL_MINT = 'So11111111111111111111111111111111111111112';
  const lamports = Math.floor(allocation.amountSol * LAMPORTS_PER_SOL);

  // ── Dry run simulation ────────────────────────────────────────────────────
  if (dryRun) {
    await new Promise(r => setTimeout(r, 200 + Math.random() * 300));
    return {
      success: true,
      sig: `DRY_RUN_${Date.now()}_${allocation.walletAddress.slice(0, 8)}`,
      tokensBought: Math.floor(lamports * (1 + Math.random()) * 100), // simulated amount
      priceImpactPct: Math.random() * 2,
    };
  }

  // ── Live execution ────────────────────────────────────────────────────────
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      // Step 1: Acquire RPC slot (circuit breaker / throttle)
      await acquireExecutionSlot();

      // Step 2: Fresh JIT quote (liquidity-aware)
      const quote = await fetchQuote(SOL_MINT, tokenMintAddress, lamports);

      // Step 3: Price impact guard
      const impact = parseFloat(quote.priceImpactPct) || 0;
      if (impact > MAX_PRICE_IMPACT_PCT) {
        return {
          success: false,
          priceImpactPct: impact,
          error: `Price impact demasiado alto: ${impact.toFixed(2)}% > ${MAX_PRICE_IMPACT_PCT}%`,
        };
      }

      // Step 4: Priority fee from ExecutionRiskEngine
      const engine = ExecutionRiskEngine.getInstance();
      const feeParams = engine.reserveFee(allocation.walletId, lamports);

      // Step 5: Swap transaction from Jupiter
      const swapTxB64 = await fetchSwapTransaction(
        quote,
        allocation.walletAddress,
        feeParams.maxLamports,
        feeParams.priorityLevel
      );

      // Step 6: Deserialize, sign, send
      const kp = Keypair.fromSecretKey(bs58.decode(decryptWalletKey(allocation.encryptedPrivateKey)));
      const txBuf = Buffer.from(swapTxB64, 'base64');
      let sig: string;
      let txBlockhash: string;
      let lastValidBlockHeight: number;

      let isVersioned = false;
      let vTx: VersionedTransaction | null = null;
      try {
        vTx = VersionedTransaction.deserialize(txBuf);
        isVersioned = true;
      } catch (e) {
        // Not a versioned transaction, will try legacy fallback below
      }

      if (isVersioned && vTx) {
        txBlockhash = vTx.message.recentBlockhash;
        const bh = await getSharedBlockhash(rpc);
        lastValidBlockHeight = bh.lastValidBlockHeight;
        vTx.sign([kp]);
        sig = await rpc.sendRawTransaction(vTx.serialize(), { maxRetries: 2 });
      } else {
        const tx = Transaction.from(txBuf);
        const bh = await getSharedBlockhash(rpc);
        txBlockhash = tx.recentBlockhash ?? bh.blockhash;
        lastValidBlockHeight = bh.lastValidBlockHeight;
        tx.sign(kp);
        sig = await rpc.sendRawTransaction(tx.serialize(), { maxRetries: 2 });
      }

      // Step 7: Confirm
      await confirmTransactionPoll(rpc, sig, lastValidBlockHeight, 'confirmed');

      engine.settleFee(feeParams.reservationId);

      const tokensBought = parseInt(quote.outAmount, 10);
      return { success: true, sig, tokensBought, priceImpactPct: parseFloat(quote.priceImpactPct) };

    } catch (err: unknown) {
      let errMsg = err instanceof Error ? err.message : String(err);
      
      if (err instanceof SendTransactionError) {
        let logs: string[] | null = null;
        if (err.logs) {
          logs = err.logs;
        } else if (typeof err.getLogs === 'function') {
          // getLogs returns a Promise in some web3.js versions, but we'll try to handle it gracefully
          try {
            const logsResult = err.getLogs(rpc);
            if (logsResult instanceof Promise) {
              logs = await logsResult.catch(() => null);
            } else {
              logs = logsResult;
            }
          } catch (e) {
            logs = null;
          }
        }
        
        if (logs) {
          errMsg = `${errMsg}. \nLogs: \n${JSON.stringify(logs, null, 2)}`;
        }
      }

      // Report 429 if relevant so circuit breaker state is accurate
      if (errMsg.includes('429') || errMsg.includes('Too Many')) {
        await report429().catch(() => {});
      }
      if (attempt === MAX_RETRIES) {
        return { success: false, error: errMsg };
      }
      // Exponential backoff before retry — with extended delay for 429s
      let backoff = 1000 * Math.pow(2, attempt);
      if (errMsg.includes('429') || errMsg.includes('Too Many')) {
        backoff = 15000 + Math.random() * 5000; // Wait 15-20s on 429 to let it clear
      }
      await new Promise(r => setTimeout(r, backoff));
    }
  }
  return { success: false, error: 'Máximo de reintentos alcanzado' };
}

// ─── MAIN ENGINE ──────────────────────────────────────────────────────────────

/**
 * Orchestrates the full distributed entry (buy) operation:
 *  1. Compute allocations (post-prune)
 *  2. Persist session + per-wallet allocation records
 *  3. Schedule waves
 *  4. Execute wave-by-wave with adaptive delays and JIT quotes
 *  5. Update session status on completion
 */
export async function runDistributedEntry(opts: EntryEngineOptions): Promise<EntryEngineResult> {
  const {
    rpc, tokenMintAddress, totalBudgetSol, maxWallets,
    distributionProfile, dryRun, onProgress,
  } = opts;

  // ── Step 1: Compute allocations ────────────────────────────────────────────
  let allocations: WalletAllocation[];
  try {
    allocations = await computeAllocations(
      rpc, tokenMintAddress, totalBudgetSol, maxWallets, distributionProfile
    );
  } catch (err: unknown) {
    throw new Error(`Preflight fallido: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── Step 2: Persist session ────────────────────────────────────────────────
  const session = await DistributedEntrySession.create({
    tokenAddress: tokenMintAddress,
    totalBudgetSol,
    maxWallets,
    distributionProfile,
    status: 'running',
    dryRun,
  });
  const sessionId = (session._id as mongoose.Types.ObjectId).toString();

  // Persist individual allocation records (separate collection — no bloat)
  await DistributedEntryAllocation.insertMany(
    allocations.map(a => ({
      sessionId: session._id,
      walletAddress: a.walletAddress,
      amountSol: a.amountSol,
      status: 'pending',
    }))
  );

  // ── Step 3: Build waves with adaptive delays ───────────────────────────────
  // Pump.fun: each wallet = its own wave (sequential buying on bonding curve)
  const healthy = await isRpcHealthy();
  const waves = buildWaves(allocations, healthy);
  const estDuration = estimateDuration(waves);

  const startTime = Date.now();

  const buildBar = (current: number, total: number, len = 20): string => {
    if (total === 0) return '░'.repeat(len);
    const filled = Math.round((current / total) * len);
    return '▓'.repeat(filled) + '░'.repeat(len - filled);
  };

  const formatElapsed = (ms: number): string => {
    const secs = Math.floor(ms / 1000);
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    const remainSecs = secs % 60;
    return `${mins}m ${remainSecs}s`;
  };

  await onProgress(
    `⏳ *Iniciando Compra Distribuida...*\n\n` +
    `\`[${buildBar(0, 1)}]\` *0%*\n\n` +
    `🌊 *${allocations.length} wallets* en *${waves.length} waves* secuenciales\n` +
    `📈 Modo: Bonding Curve secuencial (anti-autoimpacto)\n` +
    `⏱ Duración estimada: *${estDuration}*\n\n` +
    `${dryRun ? '🧪 _Modo Simulacro — sin transacciones reales._' : '🔴 _Ejecución en Mainnet._'}`
  );

  // ── Step 4: Execute waves ──────────────────────────────────────────────────
  let totalSuccess = 0;
  let totalFailed  = 0;
  let totalSolSpent = 0;
  let totalTokensBought = 0;
  let cumulativePriceImpact = 0;
  let abortedByImpact = false;

  const failures: { walletAddress: string; error: string }[] = [];
  const formatAddress = (addr: string): string => `${addr.slice(0, 4)}...${addr.slice(-4)}`;

  for (const wave of waves) {
    // ── Cumulative Price Impact Guard (Pump.fun Bonding Curve Protection) ────
    // If our own sequential purchases have inflated the price beyond the
    // safety threshold, we STOP buying to avoid a self-inflicted rug.
    if (cumulativePriceImpact >= MAX_CUMULATIVE_IMPACT_PCT) {
      abortedByImpact = true;
      const remainingWallets = wave.allocations.length;
      await onProgress(
        `🛑 *IMPACTO ACUMULADO ${cumulativePriceImpact.toFixed(1)}%* supera límite de ${MAX_CUMULATIVE_IMPACT_PCT}%.\n` +
        `Abortando ${waves.length - wave.index} waves restantes (${remainingWallets} wallets).\n` +
        `_La bonding curve subió demasiado con nuestras propias compras._`
      );

      // Mark remaining allocations as skipped
      for (const remaining of wave.allocations) {
        await DistributedEntryAllocation.updateOne(
          { sessionId: session._id, walletAddress: remaining.walletAddress },
          { $set: { status: 'skipped', error: `Impacto acumulado ${cumulativePriceImpact.toFixed(1)}% > ${MAX_CUMULATIVE_IMPACT_PCT}%` } }
        );
      }
      break;
    }

    // Pre-wave delay (first wave = 0ms)
    if (wave.delayMsBeforeWave > 0) {
      await new Promise(r => setTimeout(r, wave.delayMsBeforeWave));
    }

    // Execute wallets within this wave (size=1 for Pump.fun sequential mode)
    const results = await Promise.allSettled(
      wave.allocations.map(allocation =>
        executeSwapForWallet(rpc, allocation, tokenMintAddress, dryRun)
      )
    );

    // Process results
    for (let i = 0; i < results.length; i++) {
      const allocation = wave.allocations[i];
      const result = results[i];

      if (result.status === 'fulfilled' && result.value.success) {
        totalSuccess++;
        totalSolSpent    += allocation.amountSol;
        totalTokensBought += result.value.tokensBought ?? 0;
        cumulativePriceImpact += result.value.priceImpactPct ?? 0;

        await DistributedEntryAllocation.updateOne(
          { sessionId: session._id, walletAddress: allocation.walletAddress },
          {
            $set: {
              status: 'success',
              txSignature: result.value.sig,
              amountTokenBought: result.value.tokensBought,
              priceImpactPct: result.value.priceImpactPct,
            },
          }
        );
      } else {
        totalFailed++;
        const errMsg =
          result.status === 'rejected'
            ? String(result.reason)
            : result.value.error ?? 'Error desconocido';

        failures.push({ walletAddress: allocation.walletAddress, error: errMsg });

        await DistributedEntryAllocation.updateOne(
          { sessionId: session._id, walletAddress: allocation.walletAddress },
          { $set: { status: 'failed', error: errMsg }, $inc: { retryCount: 1 } }
        );
      }
    }

    // Update session metrics after each wave
    await DistributedEntrySession.updateOne(
      { _id: session._id },
      {
        $set: {
          totalTxSent:      totalSuccess + totalFailed,
          totalTxSuccess:   totalSuccess,
          totalTxFailed:    totalFailed,
          totalSolSpent,
          totalTokensBought,
        },
      }
    );

    const pct = Math.round(((wave.index + 1) / waves.length) * 100);
    const elapsed = Date.now() - startTime;

    let failureSection = '';
    if (failures.length > 0) {
      failureSection = `\n\n⚠️ *Últimos Fallos:*\n` +
        failures.slice(-3).map(f => `• \`${formatAddress(f.walletAddress)}\`: _${f.error}_`).join('\n');
    }

    await onProgress(
      `⏳ *Progreso de Compra Distribuida:*\n\n` +
      `\`[${buildBar(wave.index + 1, waves.length)}]\` *${pct}%*\n\n` +
      `🌊 *Wave:* ${wave.index + 1}/${waves.length}\n` +
      `✅ *Éxitos:* ${totalSuccess} | ❌ *Fallos:* ${totalFailed}\n` +
      `💰 *SOL Invertido:* ${totalSolSpent.toFixed(4)}\n` +
      `📈 *Impacto Acumulado:* ${cumulativePriceImpact.toFixed(1)}%\n` +
      `⏱ *Tiempo:* ${formatElapsed(elapsed)}` +
      failureSection
    );
  }

  // ── Step 5: Finalize session ───────────────────────────────────────────────
  const finalStatus = totalFailed === allocations.length ? 'failed' : 'completed';
  await DistributedEntrySession.updateOne(
    { _id: session._id },
    {
      $set: {
        status: finalStatus,
        ...(abortedByImpact ? { errorMessage: `Abortado por impacto acumulado: ${cumulativePriceImpact.toFixed(1)}%` } : {}),
      },
    }
  );

  return { sessionId, totalSuccess, totalFailed, totalSolSpent, totalTokensBought, elapsedMs: Date.now() - startTime, failures };
}
