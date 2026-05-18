import dotenv from 'dotenv';
import { Connection, Keypair, Transaction, VersionedTransaction, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { Telegraf } from 'telegraf';
import bs58 from 'bs58';
import { connectDB } from '../utils/db';
import Wallet, { decryptWalletKey } from '../models/Wallet';
import Project from '../models/Project';
import type { WalletPersona } from '../models/Wallet';
import { register429Error, startRpcHealthPolling } from '../utils/rpcHealth';

dotenv.config();

const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const panicRpc = new Connection(process.env.HELIUS_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');
const LOG_GROUP_ID = process.env.LOG_GROUP_ID;

connectDB();
console.log('🚀 Token Worker v4.0.2 (Agent Edition) operativo');

// Start RPC health monitor — alerts go to the Telegram log group
startRpcHealthPolling((msg) => {
  if (LOG_GROUP_ID) {
    bot.telegram.sendMessage(LOG_GROUP_ID, msg, { parse_mode: 'Markdown' }).catch(() => {});
  }
}, 30000);

// ─── HELPERS ───────────────────────────────────────────────────────────────────
function randomBetween(min: number, max: number): number {
  return Math.random() * (max - min) + min;
}

async function sendLog(message: string) {
  if (!LOG_GROUP_ID) return;
  try {
    await bot.telegram.sendMessage(LOG_GROUP_ID, `🤖 *WORKER*\n\n${message}`, { parse_mode: 'Markdown' });
  } catch (err) { console.error('Worker log error:', err); }
}

// ─── PERSONA PROFILES (Zero-cost behavioral differentiation) ──────────────────
interface PersonaProfile {
  buyBias: number;          // Probability of buying (0.0 - 1.0)
  amountMultiplier: number; // Multiplier on base amount
  delayMultiplier: number;  // Multiplier on base delay
  skipChance: number;       // Probability of skipping a turn (0.0 - 1.0)
  maxOpsBeforeSleep: number; // Max operations before going dormant
  sleepCycles: number;       // How many cycles to sleep after maxOps
}

const PERSONA_PROFILES: Record<WalletPersona, PersonaProfile> = {
  scalper: {
    buyBias: 0.65,
    amountMultiplier: 0.5,
    delayMultiplier: 0.5,
    skipChance: 0.05,
    maxOpsBeforeSleep: 999, // Rarely sleeps
    sleepCycles: 2,
  },
  hodler: {
    buyBias: 0.85,
    amountMultiplier: 2.0,
    delayMultiplier: 3.0,
    skipChance: 0.40,
    maxOpsBeforeSleep: 5,
    sleepCycles: 10, // Long dormancy
  },
  swing: {
    buyBias: 0.50,
    amountMultiplier: 1.0,
    delayMultiplier: 1.0,
    skipChance: 0.10,
    maxOpsBeforeSleep: 15,
    sleepCycles: 5,
  },
  sniper: {
    buyBias: 0.90,
    amountMultiplier: 1.5,
    delayMultiplier: 0.3,
    skipChance: 0.50,
    maxOpsBeforeSleep: 3,
    sleepCycles: 15, // Fires then disappears
  },
  cold: {
    buyBias: 0,
    amountMultiplier: 0,
    delayMultiplier: 0,
    skipChance: 1.0, // ALWAYS skips — never operates
    maxOpsBeforeSleep: 0,
    sleepCycles: 999,
  },
  panic: {
    buyBias: 0.70,
    amountMultiplier: 1.2,
    delayMultiplier: 0.8,
    skipChance: 0.15,
    maxOpsBeforeSleep: 3, // Buys 1-3 times then dumps everything
    sleepCycles: 999,     // Never comes back
  },
};

// ─── WALLET STATE TRACKING (in-memory, resets on restart) ─────────────────────
const walletOpsCount = new Map<string, number>();
const walletSleepUntil = new Map<string, number>(); // cycle number to wake up
const agentNextExecution = new Map<string, number>(); // timestamp for async scheduler
let globalCycle = 0;

// ─── CONCURRENCY CONTROL ──────────────────────────────────────────────────────
let activeConcurrentSwaps = 0;
const MAX_CONCURRENT_SWAPS = 3; // RPC público: máximo 3 swaps paralelos simultáneos


// ─── ANTI-FINGERPRINT: RANDOMIZED SWAP ────────────────────────────────────────
async function executeSwap(walletPK: string, tokenMint: string, amountSol: number, isBuy: boolean, isDryRun: boolean, isPanic = false): Promise<{ success: boolean, estimatedCostSol?: number, isDryRun?: boolean }> {
  const activeRpc = isPanic ? panicRpc : rpc;
  try {
    const kp = Keypair.fromSecretKey(bs58.decode(walletPK));
    const inputMint = isBuy
      ? 'So11111111111111111111111111111111111111112'
      : tokenMint;
    const outputMint = isBuy
      ? tokenMint
      : 'So11111111111111111111111111111111111111112';

    let finalAmountRaw: string;
    if (isBuy) {
      finalAmountRaw = Math.floor(amountSol * LAMPORTS_PER_SOL).toString();
    } else {
      if (isDryRun) {
        finalAmountRaw = Math.floor(amountSol * LAMPORTS_PER_SOL).toString();
      } else {
        const tokAccts = await activeRpc.getTokenAccountsByOwner(kp.publicKey, { programId: TOKEN_PROGRAM_ID });
        if (!tokAccts.value.length) return { success: false };
        const bal = await activeRpc.getTokenAccountBalance(tokAccts.value[0].pubkey);
        if (!bal.value.amount || bal.value.amount === '0') return { success: false };
        finalAmountRaw = bal.value.amount;
      }
    }

    // Anti-fingerprint: randomize slippage between 100-350 bps per swap (normal traffic)
    const slippageBps = Math.floor(randomBetween(100, 350));
    
    // Priority fee jitter
    const priorityFee = Math.floor(randomBetween(1000, 5000));
    const estimatedCostSol = (5000 + priorityFee) / LAMPORTS_PER_SOL;

    const quoteR = await fetch(`https://api.jup.ag/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${finalAmountRaw}&slippageBps=${slippageBps}`);
    const quote = await quoteR.json();
    if (!quote || quote.error) return { success: false };

    // ─── DRY-RUN INTERCEPTION (Optimized) ──────────────────────────────────
    if (isDryRun) {
      const simulatedFee = (5000 + priorityFee) / LAMPORTS_PER_SOL;
      const outAmount = Number(quote.outAmount || 0) / (isBuy ? 1 : LAMPORTS_PER_SOL);
      console.log(`[DRY-RUN] 🧪 ${isBuy ? 'BUY' : 'SELL'} ${amountSol.toFixed(4)} SOL | slip: ${slippageBps}bps | fee: ~${simulatedFee.toFixed(6)} SOL | sim-out: ${outAmount}`);
      return { success: true, estimatedCostSol: simulatedFee, isDryRun: true };
    }
    // ───────────────────────────────────────────────────────────

    const swapR = await fetch('https://api.jup.ag/swap/v1/swap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: kp.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
        prioritizationFeeLamports: priorityFee,
      }),
    });
    const swap = await swapR.json();
    if (!swap.swapTransaction) return { success: false };

    const txBuf = Buffer.from(swap.swapTransaction, 'base64');
    
    // Jupiter v1 returns VersionedTransactions — must use VersionedTransaction.deserialize()
    let sig: string;
    try {
      const vTx = VersionedTransaction.deserialize(txBuf);
      vTx.sign([kp]);
      sig = await activeRpc.sendRawTransaction(vTx.serialize(), {
        skipPreflight: false,
        maxRetries: 2, // Limit retries to reduce RPC hammering
      });
    } catch {
      // Fallback to legacy Transaction format for older swap responses
      const tx = Transaction.from(txBuf);
      tx.sign(kp);
      sig = await activeRpc.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        maxRetries: 2,
      });
    }

    // Use a single confirmation with timeout instead of aggressive polling
    const latestBlockhash = await activeRpc.getLatestBlockhash('confirmed');
    await activeRpc.confirmTransaction({
      signature: sig,
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
    }, 'confirmed');

    console.log(`[SWAP] ${isBuy ? 'BUY' : 'SELL'} ${amountSol.toFixed(4)} SOL | slip: ${slippageBps}bps | fee: ~${estimatedCostSol.toFixed(6)} SOL | sig: ${sig}`);
    return { success: true, estimatedCostSol };
  } catch (err: any) {
    // Register 429s in MongoDB so both bot and worker share the same counter
    if (String(err?.message || err).includes('429')) {
      register429Error().catch(() => {}); // async, fire and forget
    }
    console.error('[SWAP FAILED — no retry (human behavior)]', err);
    return { success: false };
  }
}

// ─── PANIC SELL: dump everything at a loss ────────────────────────────────────
async function executePanicSell(walletPK: string, tokenMint: string, isDryRun: boolean): Promise<boolean> {
  console.log('[PANIC] Wallet entering panic sell mode — dumping all tokens');
  const res = await executeSwap(walletPK, tokenMint, 0, false, isDryRun, true); // amount ignored for sells, isPanic = true
  return res.success;
}

// ─── MICROTRAFFIC LOOP (PERSONA-AWARE) ────────────────────────────────────────
// ─── MICROTRAFFIC AGENT SCHEDULER (ASYNCHRONOUS) ─────────────────────────────
function getRandomPersona(): WalletPersona {
  const p = Object.keys(PERSONA_PROFILES);
  return p[Math.floor(Math.random() * p.length)] as WalletPersona;
}

const executeAgentTurn = async (wallet: any, project: any) => {
  const walletId = wallet.address;
  try {
    globalCycle++;

    const basePersona: WalletPersona = wallet.persona || 'swing';
    let persona = basePersona;
    const baseProfile = PERSONA_PROFILES[basePersona];

    // Read opsCount for fatigue
    const opsCount = walletOpsCount.get(walletId) || 0;
    const fatigueRatio = opsCount / baseProfile.maxOpsBeforeSleep;
    
    // ── Fatigue (Stateful Drift) ──
    if (fatigueRatio > 0.8 && Math.random() < 0.5) {
      // High fatigue: 50% chance to drift to Cold or Panic
      persona = Math.random() < 0.5 ? 'cold' : 'panic';
      console.log(`[FATIGUE] Wallet ${walletId.slice(0, 8)}... exhausted (ops: ${opsCount}/${baseProfile.maxOpsBeforeSleep}). Drifting to ${persona.toUpperCase()}`);
    } else if (Math.random() < 0.10) {
      // Normal drift (reduced from 15% to 10%)
      persona = getRandomPersona();
      console.log(`[DRIFT] Wallet ${walletId.slice(0, 8)}... (Dominant: ${basePersona}) acting as ${persona.toUpperCase()} this turn`);
    }

    const profile = PERSONA_PROFILES[persona];

    // ── Cold Wallet: NEVER operates ──
    if (persona === 'cold') {
      console.log(`[SKIP] ${walletId.slice(0, 8)}... is COLD — never operates`);
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
      agentNextExecution.set(walletId, Date.now() + delay);
      return;
    }

    // ── Dead Cycle: check if wallet is sleeping ──
    const sleepUntil = walletSleepUntil.get(walletId) || 0;
    if (globalCycle < sleepUntil) {
      console.log(`[SLEEP] ${walletId.slice(0, 8)}... (${persona}) dormant until cycle ${sleepUntil}`);
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
      agentNextExecution.set(walletId, Date.now() + delay);
      return;
    }

    // ── Skip Chance: persona-based probability of doing nothing ──
    if (Math.random() < profile.skipChance) {
      console.log(`[SKIP] ${walletId.slice(0, 8)}... (${persona}) skipped this turn`);
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000 * profile.delayMultiplier;
      agentNextExecution.set(walletId, Date.now() + delay);
      return;
    }

    // ── Retirement (Wallet Lifecycle) ──
    // 0.5% chance per turn to retire permanently and return funds to master (simulated by a final sell)
    if (!wallet.retired && Math.random() < 0.005) {
      console.log(`[RETIREMENT] ${walletId.slice(0, 8)}... abandoning project permanently.`);
      const pk = decryptWalletKey(wallet.privateKey);
      await executePanicSell(pk, project.tokenAddress, !!project.dryRunEnabled);
      
      await Wallet.updateOne({ _id: wallet._id }, { retired: true });
      await sendLog(`🪦 *WALLET JUBILADA*\n📬 \`${walletId.slice(0, 12)}...\`\n💀 Vendió todo y se retiró del enjambre para siempre.`);
      
      agentNextExecution.set(walletId, Infinity);
      return;
    }

    // ── Track operations count ──
    const nextOpsCount = opsCount + 1;
    walletOpsCount.set(walletId, nextOpsCount);

    // ── Panic Wallet: after N ops, dump everything and go dormant forever ──
    if (persona === 'panic' && opsCount >= profile.maxOpsBeforeSleep) {
      console.log(`[PANIC] ${walletId.slice(0, 8)}... dumping tokens after ${opsCount} ops`);
      const pk = decryptWalletKey(wallet.privateKey);
      const success = await executePanicSell(pk, project.tokenAddress, !!project.dryRunEnabled);
      if (success) {
        await sendLog(`🔴 *PANIC SELL* (Persona)\n📬 \`${walletId.slice(0, 12)}...\`\n💀 Vendió todo con pérdida tras ${opsCount} operaciones`);
      }
      walletSleepUntil.set(walletId, globalCycle + 999999); // Dormant forever
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
      agentNextExecution.set(walletId, Date.now() + delay);
      return;
    }

    // ── Dead Cycle: after maxOps, go dormant for N cycles ──
    if (opsCount >= profile.maxOpsBeforeSleep) {
      console.log(`[DORMANT] ${walletId.slice(0, 8)}... (${persona}) going to sleep for ${profile.sleepCycles} cycles`);
      walletSleepUntil.set(walletId, globalCycle + profile.sleepCycles);
      walletOpsCount.set(walletId, 0); // Reset counter
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
      agentNextExecution.set(walletId, Date.now() + delay);
      return;
    }

    // ── Execute swap with persona-adjusted parameters ──
    const pk = decryptWalletKey(wallet.privateKey);

    // Persona-adjusted amount (±30% jitter on top)
    const baseAmount = randomBetween(project.microtrafficBuyMin, project.microtrafficBuyMax) * profile.amountMultiplier;
    const jitter = baseAmount * randomBetween(-0.3, 0.3);
    const finalAmount = Math.max(0.0001, baseAmount + jitter);

    // Persona-adjusted buy/sell bias
    const isBuy = Math.random() < profile.buyBias;
    const isDryRun = !!project.dryRunEnabled;
    const { success, estimatedCostSol } = await executeSwap(pk, project.tokenAddress, finalAmount, isBuy, isDryRun);

    if (success) {
      const dryLabel = isDryRun ? '🧪 *[SIMULACRO]* ' : '';
      await sendLog(`${dryLabel}⚡ Microswap: ${isBuy ? '🟢 BUY' : '🔴 SELL'} ${finalAmount.toFixed(4)} SOL\n🎭 Persona: ${persona.toUpperCase()}\n💸 Fee Est: ~${estimatedCostSol?.toFixed(6)} SOL\n📬 \`${walletId.slice(0, 12)}...\``);
    }

    // Persona-adjusted delay
    const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000 * profile.delayMultiplier;
    agentNextExecution.set(walletId, Date.now() + delay);
  } catch (err) {
    console.error(`Agent error ${walletId}:`, err);
    agentNextExecution.set(walletId, Date.now() + 30000);
  }
};

const schedulerLoop = async () => {
  try {
    const project = await Project.findOne({});
    if (!project || !project.microtrafficEnabled || !project.tokenAddress) return;

    // Only load non-retired wallets
    const wallets = await Wallet.find({ type: 'sub', retired: { $ne: true } });
    if (wallets.length === 0) return;

    const now = Date.now();

    for (const wallet of wallets) {
      const walletId = wallet.address;
      let nextExec = agentNextExecution.get(walletId);

      if (nextExec === undefined) {
        // [STAGGERED STARTUP] 
        const staggerDelay = randomBetween(1000, project.microtrafficDelayMax * 1000);
        nextExec = Date.now() + staggerDelay;
        agentNextExecution.set(walletId, nextExec);
      }
      
      // If it's time to execute and it's not currently running
      if (now >= nextExec) {
        if (activeConcurrentSwaps >= MAX_CONCURRENT_SWAPS) {
    // Congestion jitter
      const congestionDelay = randomBetween(3000, 8000);
      agentNextExecution.set(walletId, now + congestionDelay);
      continue; // Skip execution this tick
        }

        activeConcurrentSwaps++;
        agentNextExecution.set(walletId, Infinity); // Mark as running to avoid concurrent overlap
        
        // Launch agent asynchronously (Desynchronization)
        Promise.resolve().then(async () => {
          try {
            await executeAgentTurn(wallet, project);
          } finally {
            activeConcurrentSwaps--; // Release semaphore token
          }
        });
      }
    }
  } catch (err) {
    console.error('Scheduler error:', err);
  }
};

const ataOwnerCache = new Map<string, string>(); // Cache para no saturar RPC

// ─── WHALE ALERT MONITOR ──────────────────────────────────────────────────────
const whaleAlertLoop = async () => {
  try {
    const project = await Project.findOne({});
    if (!project?.tokenAddress || project.whaleAlertsEnabled === false) return;

    // Get largest token accounts — uses Helius (panicRpc) to not compete with microtraffic on public RPC
    const mint = new PublicKey(project.tokenAddress);
    const largest = await panicRpc.getTokenLargestAccounts(mint);
    const supply = await panicRpc.getTokenSupply(mint);
    const totalSupply = Number(supply.value.amount);
    if (totalSupply === 0) return;

    // Get our wallet addresses for comparison
    const ourWallets = await Wallet.find({}).lean();
    const ourAddresses = new Set(ourWallets.map(w => w.address));

    for (const acct of largest.value) {
      const pct = (Number(acct.amount) / totalSupply) * 100;
      if (pct >= 1) {
        const acctAddrStr = acct.address.toBase58();
        // Caching owner
        let owner = ataOwnerCache.get(acctAddrStr);
        if (!owner) {
          try {
            const acctInfo = await panicRpc.getParsedAccountInfo(acct.address);
            owner = (acctInfo.value?.data as any)?.parsed?.info?.owner;
            if (owner) ataOwnerCache.set(acctAddrStr, owner);
          } catch {}
        }

        if (owner && !ourAddresses.has(owner)) {
          await sendLog(`🐋 *WHALE ALERT*\n📬 \`${owner.slice(0, 16)}...\`\n💰 Posee ${pct.toFixed(2)}% del supply (${acct.uiAmount?.toFixed(2)} tokens)`);
        }
      }
    }
  } catch (err) {
    console.error('Whale alert error:', err);
  }
};

// ─── START LOOPS ──────────────────────────────────────────────────────────────
setInterval(schedulerLoop, 2000); // Scheduler checks every 2s (reduce RPC polling rate)
setInterval(whaleAlertLoop, 180000); // Every 3 minutes (uses Helius RPC)
