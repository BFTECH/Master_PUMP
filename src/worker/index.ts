import dotenv from 'dotenv';
import { Connection, Keypair, Transaction, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { Telegraf } from 'telegraf';
import bs58 from 'bs58';
import { connectDB } from '../utils/db';
import Wallet, { decryptWalletKey } from '../models/Wallet';
import Project from '../models/Project';
import type { WalletPersona } from '../models/Wallet';

dotenv.config();

const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');
const LOG_GROUP_ID = process.env.LOG_GROUP_ID;

connectDB();
console.log('🚀 Token Worker v3.5 (Personas Engine) operativo');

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
let globalCycle = 0;

// ─── ANTI-FINGERPRINT: RANDOMIZED SWAP ────────────────────────────────────────
async function executeSwap(walletPK: string, tokenMint: string, amountSol: number, isBuy: boolean): Promise<boolean> {
  try {
    const kp = Keypair.fromSecretKey(bs58.decode(walletPK));
    const inputMint = isBuy
      ? 'So11111111111111111111111111111111111111112'
      : tokenMint;
    const outputMint = isBuy
      ? tokenMint
      : 'So11111111111111111111111111111111111111112';

    let amount: string;
    if (isBuy) {
      amount = Math.floor(amountSol * LAMPORTS_PER_SOL).toString();
    } else {
      // Sell: get token balance
      const tokAccts = await rpc.getTokenAccountsByOwner(kp.publicKey, { programId: TOKEN_PROGRAM_ID });
      if (tokAccts.value.length === 0) return false;
      const bal = await rpc.getTokenAccountBalance(tokAccts.value[0].pubkey);
      if (!bal.value.amount || bal.value.amount === '0') return false;
      amount = bal.value.amount;
    }

    // Anti-fingerprint: randomize slippage between 300-800 bps per swap
    const slippageBps = Math.floor(randomBetween(300, 800));

    const quoteR = await fetch(`https://quote-api.jup.ag/v6/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}`);
    const quote = await quoteR.json();
    if (!quote || quote.error) return false;

    const swapR = await fetch('https://quote-api.jup.ag/v6/swap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: kp.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
      }),
    });
    const swap = await swapR.json();
    if (!swap.swapTransaction) return false;

    const txBuf = Buffer.from(swap.swapTransaction, 'base64');
    const tx = Transaction.from(txBuf);
    tx.sign(kp);
    const sig = await rpc.sendRawTransaction(tx.serialize());
    await rpc.confirmTransaction(sig, 'confirmed');
    console.log(`[SWAP] ${isBuy ? 'BUY' : 'SELL'} ${amountSol.toFixed(4)} SOL | slip: ${slippageBps}bps | sig: ${sig}`);
    return true;
  } catch (err) {
    // Random Failure Simulation: DO NOT retry. Log and move on.
    console.error('[SWAP FAILED — no retry (human behavior)]', err);
    return false;
  }
}

// ─── PANIC SELL: dump everything at a loss ────────────────────────────────────
async function executePanicSell(walletPK: string, tokenMint: string): Promise<boolean> {
  console.log('[PANIC] Wallet entering panic sell mode — dumping all tokens');
  return executeSwap(walletPK, tokenMint, 0, false); // amount ignored for sells
}

// ─── MICROTRAFFIC LOOP (PERSONA-AWARE) ────────────────────────────────────────
let lastUsedIndex = -1;

const microtrafficLoop = async () => {
  try {
    const project = await Project.findOne({});
    if (!project || !project.microtrafficEnabled || !project.tokenAddress) return;

    const wallets = await Wallet.find({ type: 'sub' });
    if (wallets.length === 0) return;

    globalCycle++;

    // Anti-Bubble: never pick same wallet consecutively
    let idx = Math.floor(Math.random() * wallets.length);
    if (idx === lastUsedIndex && wallets.length > 1) {
      idx = (idx + 1) % wallets.length;
    }
    lastUsedIndex = idx;

    const wallet = wallets[idx];
    const persona: WalletPersona = (wallet as any).persona || 'swing';
    const profile = PERSONA_PROFILES[persona];
    const walletId = wallet.address;

    // ── Cold Wallet: NEVER operates ──
    if (persona === 'cold') {
      console.log(`[SKIP] ${walletId.slice(0, 8)}... is COLD — never operates`);
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
      setTimeout(microtrafficLoop, delay);
      return;
    }

    // ── Dead Cycle: check if wallet is sleeping ──
    const sleepUntil = walletSleepUntil.get(walletId) || 0;
    if (globalCycle < sleepUntil) {
      console.log(`[SLEEP] ${walletId.slice(0, 8)}... (${persona}) dormant until cycle ${sleepUntil}`);
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
      setTimeout(microtrafficLoop, delay);
      return;
    }

    // ── Skip Chance: persona-based probability of doing nothing ──
    if (Math.random() < profile.skipChance) {
      console.log(`[SKIP] ${walletId.slice(0, 8)}... (${persona}) skipped this turn`);
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000 * profile.delayMultiplier;
      setTimeout(microtrafficLoop, delay);
      return;
    }

    // ── Track operations count ──
    const opsCount = (walletOpsCount.get(walletId) || 0) + 1;
    walletOpsCount.set(walletId, opsCount);

    // ── Panic Wallet: after N ops, dump everything and go dormant forever ──
    if (persona === 'panic' && opsCount >= profile.maxOpsBeforeSleep) {
      console.log(`[PANIC] ${walletId.slice(0, 8)}... dumping tokens after ${opsCount} ops`);
      const pk = decryptWalletKey(wallet.privateKey);
      const success = await executePanicSell(pk, project.tokenAddress);
      if (success) {
        await sendLog(`🔴 *PANIC SELL* (Persona)\n📬 \`${walletId.slice(0, 12)}...\`\n💀 Vendió todo con pérdida tras ${opsCount} operaciones`);
      }
      walletSleepUntil.set(walletId, globalCycle + 999999); // Dormant forever
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
      setTimeout(microtrafficLoop, delay);
      return;
    }

    // ── Dead Cycle: after maxOps, go dormant for N cycles ──
    if (opsCount >= profile.maxOpsBeforeSleep) {
      console.log(`[DORMANT] ${walletId.slice(0, 8)}... (${persona}) going to sleep for ${profile.sleepCycles} cycles`);
      walletSleepUntil.set(walletId, globalCycle + profile.sleepCycles);
      walletOpsCount.set(walletId, 0); // Reset counter
      const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
      setTimeout(microtrafficLoop, delay);
      return;
    }

    // ── Execute swap with persona-adjusted parameters ──
    const pk = decryptWalletKey(wallet.privateKey);

    // Persona-adjusted amount (±30% jitter on top)
    const baseAmount = randomBetween(project.microtrafficBuyMin, project.microtrafficBuyMax) * profile.amountMultiplier;
    const jitter = baseAmount * randomBetween(-0.3, 0.3);
    const finalAmount = Math.max(0.0001, baseAmount + jitter);

    // Persona-adjusted buy/sell bias (instead of hardcoded 60/40)
    const isBuy = Math.random() < profile.buyBias;

    console.log(`[MICRO] ${persona.toUpperCase()} | ${isBuy ? 'BUY' : 'SELL'} ${finalAmount.toFixed(4)} SOL | ops: ${opsCount} | wallet: ${walletId.slice(0, 8)}...`);

    const success = await executeSwap(pk, project.tokenAddress, finalAmount, isBuy);

    if (success) {
      await sendLog(`⚡ Microswap: ${isBuy ? '🟢 BUY' : '🔴 SELL'} ${finalAmount.toFixed(4)} SOL\n🎭 Persona: ${persona}\n📬 \`${walletId.slice(0, 12)}...\``);
    }
    // If swap failed: NO retry (Random Failure Simulation — human behavior)

    // Persona-adjusted delay
    const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000 * profile.delayMultiplier;
    setTimeout(microtrafficLoop, delay);
  } catch (err) {
    console.error('Microtraffic error:', err);
    setTimeout(microtrafficLoop, 30000);
  }
};

// ─── WHALE ALERT MONITOR ──────────────────────────────────────────────────────
const whaleAlertLoop = async () => {
  try {
    const project = await Project.findOne({});
    if (!project?.tokenAddress) return;

    // Get largest token accounts
    const mint = new PublicKey(project.tokenAddress);
    const largest = await rpc.getTokenLargestAccounts(mint);
    const supply = await rpc.getTokenSupply(mint);
    const totalSupply = Number(supply.value.amount);
    if (totalSupply === 0) return;

    // Get our wallet addresses for comparison
    const ourWallets = await Wallet.find({}).lean();
    const ourAddresses = new Set(ourWallets.map(w => w.address));

    for (const acct of largest.value) {
      const pct = (Number(acct.amount) / totalSupply) * 100;
      if (pct >= 1) {
        // Check if this is NOT one of our wallets
        try {
          const acctInfo = await rpc.getParsedAccountInfo(acct.address);
          const owner = (acctInfo.value?.data as any)?.parsed?.info?.owner;
          if (owner && !ourAddresses.has(owner)) {
            await sendLog(`🐋 *WHALE ALERT*\n📬 \`${owner.slice(0, 16)}...\`\n💰 Posee ${pct.toFixed(2)}% del supply (${acct.uiAmount?.toFixed(2)} tokens)`);
          }
        } catch {}
      }
    }
  } catch (err) {
    console.error('Whale alert error:', err);
  }
};

// ─── START LOOPS ──────────────────────────────────────────────────────────────
setTimeout(microtrafficLoop, 5000);
setInterval(whaleAlertLoop, 120000); // Every 2 minutes
