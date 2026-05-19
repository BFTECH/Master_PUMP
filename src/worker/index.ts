import dotenv from 'dotenv';
import { Connection, PublicKey } from '@solana/web3.js';
import { Telegraf } from 'telegraf';
import { connectDB } from '../utils/db';
import Wallet from '../models/Wallet';
import Project from '../models/Project';
import { startRpcHealthPolling } from '../utils/rpcHealth';

dotenv.config();

const panicRpc = new Connection(process.env.HELIUS_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');
const LOG_GROUP_ID = process.env.LOG_GROUP_ID;

connectDB();
console.log('🚀 Token Worker v5.0 (Whale Monitor Edition) operativo');

// Start RPC health monitor
startRpcHealthPolling((msg) => {
  if (LOG_GROUP_ID) {
    bot.telegram.sendMessage(LOG_GROUP_ID, msg, { parse_mode: 'Markdown' }).catch(() => {});
  }
}, 30000);

async function sendLog(message: string) {
  if (!LOG_GROUP_ID) return;
  try {
    await bot.telegram.sendMessage(LOG_GROUP_ID, `🤖 *WORKER*\n\n${message}`, { parse_mode: 'Markdown' });
  } catch (err) { console.error('Worker log error:', err); }
}

const ataOwnerCache = new Map<string, string>();

// ─── WHALE ALERT MONITOR ──────────────────────────────────────────────────────
const whaleAlertLoop = async () => {
  try {
    const project = await Project.findOne({});
    if (!project?.tokenAddress || project.whaleAlertsEnabled === false) return;

    const mint = new PublicKey(project.tokenAddress);
    const largest = await panicRpc.getTokenLargestAccounts(mint);
    const supply = await panicRpc.getTokenSupply(mint);
    const totalSupply = Number(supply.value.amount);
    if (totalSupply === 0) return;

    const ourWallets = await Wallet.find({}).lean();
    const ourAddresses = new Set(ourWallets.map(w => w.address));

    for (const acct of largest.value) {
      const pct = (Number(acct.amount) / totalSupply) * 100;
      if (pct >= 1) {
        const acctAddrStr = acct.address.toBase58();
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
setInterval(whaleAlertLoop, 180000); // Every 3 minutes (uses Helius RPC)
