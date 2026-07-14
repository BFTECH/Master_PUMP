import dotenv from 'dotenv';
import { Connection, PublicKey } from '@solana/web3.js';
import { Telegraf } from 'telegraf';
import { getAssociatedTokenAddressSync, AccountLayout } from '@solana/spl-token';
import { connectDB } from '../utils/db';
import Wallet from '../models/Wallet';
import Project from '../models/Project';
import { startRpcHealthPolling } from '../utils/rpcHealth';
import { runSolvencyCheck } from '../utils/solvencyBuffer';
import { getTokenProgramId } from '../utils/tokenUtils';
import { RpcPoolManager } from '../providers/RpcPoolManager';
import Alert from '../models/Alert';

dotenv.config();

// El worker solo hace monitoreo en segundo plano. Para ahorrar créditos de Helius,
// utiliza exclusivamente el RPC Público de Solana y deja Helius libre de consumo para ventas de pánico.
const monitorRpc = new Proxy({} as Connection, {
  get(target, prop, receiver) {
    const conn = RpcPoolManager.getConnectionSync('monitoring');
    const value = Reflect.get(conn, prop);
    return typeof value === 'function' ? value.bind(conn) : value;
  }
});
const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');
const LOG_GROUP_ID = process.env.LOG_GROUP_ID;

connectDB();
console.log('🚀 Token Worker v5.0 (Whale Monitor Edition) operativo');

// Start RPC health monitor
startRpcHealthPolling((msg) => {
  if (LOG_GROUP_ID) {
    bot.telegram.sendMessage(LOG_GROUP_ID, msg, { parse_mode: 'Markdown' }).catch(() => {});
  }
}, 60000);

async function sendLog(message: string) {
  if (!LOG_GROUP_ID) return;
  try {
    await bot.telegram.sendMessage(LOG_GROUP_ID, `🤖 *WORKER*\n\n${message}`, { parse_mode: 'Markdown' });
  } catch (err) { console.error('Worker log error:', err); }
}

const ataOwnerCache = new Map<string, string>();

// BUG-12 FIX: Registro de última alerta por ballena (evita spam cada 3 minutos por el mismo holder)
const whaleLedger = new Map<string, number>(); // owner -> timestamp de última alerta
const WHALE_ALERT_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutos entre alertas por la misma ballena

// BUG-17 FIX: Async Loop Lock para evitar superposiciones concurrentes
let isWhaleLoopRunning = false;

const whaleAlertLoop = async () => {
  if (isWhaleLoopRunning) return;
  isWhaleLoopRunning = true;
  try {
    const project = await Project.findOne({});
    if (!project?.tokenAddress || project.whaleAlertsEnabled === false) {
      isWhaleLoopRunning = false;
      return;
    }

    const mint = new PublicKey(project.tokenAddress);
    const largest = await monitorRpc.getTokenLargestAccounts(mint);
    const supply = await monitorRpc.getTokenSupply(mint);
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
            const acctInfo = await monitorRpc.getParsedAccountInfo(acct.address);
            owner = (acctInfo.value?.data as any)?.parsed?.info?.owner;
            if (owner) ataOwnerCache.set(acctAddrStr, owner);
          } catch {}
        }

        if (owner && !ourAddresses.has(owner)) {
          // BUG-12 FIX: Solo alertar si no se alertó esta ballena en los últimos 30 minutos
          const lastAlert = whaleLedger.get(owner) ?? 0;
          if (Date.now() - lastAlert > WHALE_ALERT_COOLDOWN_MS) {
            await sendLog(`🐋 *WHALE ALERT*\n📬 \`${owner.slice(0, 16)}...\`\n💰 Posee ${pct.toFixed(2)}% del supply (${acct.uiAmount?.toFixed(2)} tokens)`);
            whaleLedger.set(owner, Date.now());
          }
        }
      }
    }
  } catch (err) {
    console.error('Whale alert error:', err);
  } finally {
    isWhaleLoopRunning = false;
  }
};

// BUG-17 FIX: Async Loop Lock para evitar superposiciones concurrentes
let isBalanceLoopRunning = false;

const balanceCacheLoop = async () => {
  if (isBalanceLoopRunning) return;
  isBalanceLoopRunning = true;
  try {
    const project = await Project.findOne({});
    if (!project?.tokenAddress) {
      isBalanceLoopRunning = false;
      return;
    }

    const mint = new PublicKey(project.tokenAddress);
    const tokenProgramId = await getTokenProgramId(monitorRpc, mint);
    const subWallets = await Wallet.find({ type: 'sub', retired: { $ne: true } });
    if (!subWallets.length) return;

    // Asegurar que todas tengan tokenAta precalculado en memoria para el batching
    const walletsWithAta = subWallets.map(w => {
      let tokenAta = w.tokenAta;
      if (!tokenAta) {
        try {
          tokenAta = getAssociatedTokenAddressSync(mint, new PublicKey(w.address), true, tokenProgramId).toBase58();
        } catch {
          tokenAta = '';
        }
      }
      return {
        _id: w._id,
        address: w.address,
        tokenAta,
      };
    }).filter(w => w.tokenAta !== '');

    const batchSize = 100;
    for (let i = 0; i < walletsWithAta.length; i += batchSize) {
      const batch = walletsWithAta.slice(i, i + batchSize);
      const ataKeys = batch.map(w => new PublicKey(w.tokenAta));

      let accountsInfo: any[] = [];
      try {
        accountsInfo = await monitorRpc.getMultipleAccountsInfo(ataKeys);
      } catch (rpcErr: any) {
        console.error(`[WORKER] getMultipleAccountsInfo failed for batch ${i}:`, rpcErr?.message || rpcErr);
        continue; // Intentar con el siguiente lote
      }

      const updates = [];
      for (let j = 0; j < batch.length; j++) {
        const info = accountsInfo[j];
        let balanceStr = '0';
        if (info && info.data) {
          try {
            const data = Buffer.from(info.data);
            const amount = data.readBigUInt64LE(64);
            balanceStr = amount.toString();
          } catch {}
        }

        updates.push({
          updateOne: {
            filter: { _id: batch[j]._id },
            update: {
              $set: {
                tokenAta: batch[j].tokenAta,
                lastKnownBalance: balanceStr,
                lastKnownBalanceUpdatedAt: new Date(),
              }
            }
          }
        });
      }

      if (updates.length > 0) {
        await Wallet.bulkWrite(updates, { ordered: false });
      }

      // Delay de cortesía muy pequeño entre batches de 100 para evitar rate-limits menores
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } catch (err) {
    console.error('Balance cache loop error:', err);
  } finally {
    isBalanceLoopRunning = false;
  }
};

// ─── SOLVENCY BUFFER LOOP ───────────────────────────────────────────────────
let isSolvencyLoopRunning = false;
const solvencyBufferLoop = async () => {
  if (isSolvencyLoopRunning) return;
  isSolvencyLoopRunning = true;
  try {
    await runSolvencyCheck(monitorRpc, sendLog);
  } catch (err) {
    console.error('Solvency buffer error:', err);
  } finally {
    isSolvencyLoopRunning = false;
  }
};

// ─── MOON HEARTBEAT LOOP ──────────────────────────────────────────────────────
let isMoonHeartbeatRunning = false;
const moonHeartbeatLoop = async () => {
  if (isMoonHeartbeatRunning) return;
  isMoonHeartbeatRunning = true;
  try {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    // Buscamos si hubo alguna alerta de tipo moon (Alpha=62) en las ultimas 2 horas
    const count = await Alert.countDocuments({
      createdAt: { $gte: twoHoursAgo },
      'scoreSnapshot.alphaScore': 62
    });

    if (count === 0) {
      await sendLog(`📉 *REPORTE MOON*\n\nNo se han detectado señales moon en las últimas 2 horas. Recuerda mantener la paciencia: las señales moon puras aparecen con una frecuencia promedio diaria de 1.5 tokens (aprox. 1 a 2 al día).`);
    }
  } catch (err) {
    console.error('Moon heartbeat error:', err);
  } finally {
    isMoonHeartbeatRunning = false;
  }
};

// ─── START LOOPS ──────────────────────────────────────────────────────────────
const whaleIntervalHandle = setInterval(whaleAlertLoop, 180000); // Every 3 minutes (uses Helius RPC)
const balanceIntervalHandle = setInterval(balanceCacheLoop, 60000); // Every 60 seconds (updates cache in DB)
const solvencyIntervalHandle = setInterval(solvencyBufferLoop, 120000); // Every 120 seconds
const moonHeartbeatIntervalHandle = setInterval(moonHeartbeatLoop, 2 * 60 * 60 * 1000); // Every 2 hours

// Initial runs
const whaleTimeoutHandle = setTimeout(whaleAlertLoop, 5000);
const balanceTimeoutHandle = setTimeout(balanceCacheLoop, 10000);
const solvencyTimeoutHandle = setTimeout(solvencyBufferLoop, 15000);
const moonHeartbeatTimeoutHandle = setTimeout(moonHeartbeatLoop, 60000);

const gracefulStop = (signal: string): void => {
  console.log(`⏹️ Worker: Señal ${signal} recibida. Cerrando worker limpiamente...`);
  clearInterval(whaleIntervalHandle);
  clearInterval(balanceIntervalHandle);
  clearInterval(solvencyIntervalHandle);
  clearInterval(moonHeartbeatIntervalHandle);
  clearTimeout(whaleTimeoutHandle);
  clearTimeout(balanceTimeoutHandle);
  clearTimeout(solvencyTimeoutHandle);
  clearTimeout(moonHeartbeatTimeoutHandle);
  process.exit(0);
};

process.once('SIGINT', () => gracefulStop('SIGINT'));
process.once('SIGTERM', () => gracefulStop('SIGTERM'));
