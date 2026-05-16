import dotenv from 'dotenv';
import { Connection, Keypair, Transaction, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { Telegraf } from 'telegraf';
import bs58 from 'bs58';
import { connectDB } from '../utils/db';
import Wallet, { decryptWalletKey } from '../models/Wallet';
import Project from '../models/Project';

dotenv.config();

const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');
const LOG_GROUP_ID = process.env.LOG_GROUP_ID;

connectDB();
console.log('🚀 Token Worker operativo');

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

// ─── ANTI-BUBBLE: RANDOMIZED SWAP ─────────────────────────────────────────────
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

    const quoteR = await fetch(`https://quote-api.jup.ag/v6/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=500`);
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
    console.log(`[SWAP] ${isBuy ? 'BUY' : 'SELL'} ${amountSol.toFixed(4)} SOL | sig: ${sig}`);
    return true;
  } catch (err) {
    console.error('[SWAP ERROR]', err);
    return false;
  }
}

// ─── MICROTRAFFIC LOOP ─────────────────────────────────────────────────────────
let lastUsedIndex = -1;

const microtrafficLoop = async () => {
  try {
    const project = await Project.findOne({});
    if (!project || !project.microtrafficEnabled || !project.tokenAddress) return;

    const wallets = await Wallet.find({ type: 'sub' });
    if (wallets.length === 0) return;

    // Anti-Bubble: never pick same wallet consecutively
    let idx = Math.floor(Math.random() * wallets.length);
    if (idx === lastUsedIndex && wallets.length > 1) {
      idx = (idx + 1) % wallets.length;
    }
    lastUsedIndex = idx;

    const wallet = wallets[idx];
    const pk = decryptWalletKey(wallet.privateKey);

    // Anti-Bubble: randomize amount ±30%
    const baseAmount = randomBetween(project.microtrafficBuyMin, project.microtrafficBuyMax);
    const jitter = baseAmount * randomBetween(-0.3, 0.3);
    const finalAmount = Math.max(0.0001, baseAmount + jitter);

    // Anti-Bubble: random buy/sell (60% buy, 40% sell)
    const isBuy = Math.random() < 0.6;

    console.log(`[MICRO] ${isBuy ? 'BUY' : 'SELL'} ${finalAmount.toFixed(4)} SOL | wallet: ${wallet.address.slice(0, 8)}...`);

    const success = await executeSwap(pk, project.tokenAddress, finalAmount, isBuy);

    if (success) {
      await sendLog(`⚡ Microswap: ${isBuy ? '🟢 BUY' : '🔴 SELL'} ${finalAmount.toFixed(4)} SOL\n📬 \`${wallet.address.slice(0, 12)}...\``);
    }

    // Anti-Bubble: random delay for next execution
    const delay = randomBetween(project.microtrafficDelayMin, project.microtrafficDelayMax) * 1000;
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
