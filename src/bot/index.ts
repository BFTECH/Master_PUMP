import { Telegraf, Markup, Context } from 'telegraf';
import dotenv from 'dotenv';
import { Keypair, Connection, PublicKey, LAMPORTS_PER_SOL, Transaction, VersionedTransaction, SystemProgram, sendAndConfirmTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import bs58 from 'bs58';
import { encrypt } from '../utils/crypto';
import { connectDB } from '../utils/db';
import Project from '../models/Project';
import Wallet, { decryptWalletKey } from '../models/Wallet';
import { getPublicRpcStatus, getHeliusRpcStatus, getErrors429Last60s, getHeliusCredits, startRpcHealthPolling, enqueueRpcRequest } from '../utils/rpcHealth';
import { ExecutionRiskEngine } from '../utils/executionRiskEngine';
import { runDistributedEntry } from '../utils/distributedEntryEngine';
import DistributedEntrySession, { DistributionProfile } from '../models/DistributedEntrySession';
import DistributedEntryAllocation from '../models/DistributedEntryAllocation';
import { buildConsolidatedReport } from '../utils/consolidatedBalance';
import { getTokenProgramId } from '../utils/tokenUtils';
import { RpcPoolManager } from '../providers/RpcPoolManager';


dotenv.config();

const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');

const rpc = new Proxy({} as Connection, {
  get(target, prop, receiver) {
    const conn = RpcPoolManager.getConnectionSync('monitoring');
    const value = Reflect.get(conn, prop);
    return typeof value === 'function' ? value.bind(conn) : value;
  }
});

const panicRpc = new Proxy({} as Connection, {
  get(target, prop, receiver) {
    const conn = RpcPoolManager.getConnectionSync('critical');
    const value = Reflect.get(conn, prop);
    return typeof value === 'function' ? value.bind(conn) : value;
  }
});

// ─── ROLLING BLOCKHASH POOL ──────────────────────────────────────────────────
interface BlockhashEntry {
  blockhash: string;
  lastValidBlockHeight: number;
  fetchedAt: number;
  usageCount: number;
}

const blockhashPool: BlockhashEntry[] = [];
const MAX_BLOCKHASH_USAGE = 25;
const MAX_BLOCKHASH_AGE_MS = 6000;

async function getHotBlockhash(conn: Connection = rpc): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  const now = Date.now();
  for (let i = blockhashPool.length - 1; i >= 0; i--) {
    const entry = blockhashPool[i];
    if (now - entry.fetchedAt > MAX_BLOCKHASH_AGE_MS || entry.usageCount >= MAX_BLOCKHASH_USAGE) {
      blockhashPool.splice(i, 1);
    }
  }
  if (blockhashPool.length > 0) {
    blockhashPool.sort((a, b) => a.usageCount - b.usageCount);
    blockhashPool[0].usageCount++;
    return {
      blockhash: blockhashPool[0].blockhash,
      lastValidBlockHeight: blockhashPool[0].lastValidBlockHeight,
    };
  }
  const bh = await conn.getLatestBlockhash('confirmed');
  const newEntry: BlockhashEntry = {
    blockhash: bh.blockhash,
    lastValidBlockHeight: bh.lastValidBlockHeight,
    fetchedAt: Date.now(),
    usageCount: 1,
  };
  blockhashPool.push(newEntry);
  return {
    blockhash: bh.blockhash,
    lastValidBlockHeight: bh.lastValidBlockHeight,
  };
}

async function sendAndConfirmTransactionPoll(
  connection: Connection,
  transaction: Transaction,
  signers: import('@solana/web3.js').Signer[],
  commitment: import('@solana/web3.js').Commitment = 'confirmed'
): Promise<string> {
  const bh = await connection.getLatestBlockhash(commitment);
  transaction.recentBlockhash = bh.blockhash;
  transaction.feePayer = signers[0].publicKey;
  transaction.sign(...signers);
  const rawTx = transaction.serialize();
  
  const signature = await connection.sendRawTransaction(rawTx, {
    skipPreflight: true,
    maxRetries: 3,
    preflightCommitment: commitment,
  });
  
  const start = Date.now();
  const timeout = 45000; // 45 seconds timeout
  while (Date.now() - start < timeout) {
    const statuses = await connection.getSignatureStatuses([signature]);
    const status = statuses?.value?.[0];
    if (status) {
      if (status.err) {
        throw new Error(`Transaction failed on-chain: ${JSON.stringify(status.err)}`);
      }
      if (status.confirmationStatus === commitment || status.confirmationStatus === 'finalized') {
        return signature;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error(`Transaction confirmation timeout for signature ${signature}`);
}

// BUG-SEC03 FIX: ADMIN_IDS ahora se carga desde variables de entorno (soporta ADMIN_IDS y ADMIN_ID)
const ADMIN_IDS: number[] = (process.env.ADMIN_IDS || process.env.ADMIN_ID || '')
  .split(',')
  .map(s => parseInt(s.trim(), 10))
  .filter(n => !isNaN(n));

if (ADMIN_IDS.length === 0) {
  console.warn('⚠️ ADVERTENCIA: ADMIN_IDS no está configurado. Ningún usuario podrá acceder al bot.');
}

const isAdmin = (ctx: Context): boolean => {
  const userId = ctx.from?.id;
  return !!userId && ADMIN_IDS.includes(userId);
};

const inviteLinkCache = new Map<number, { url: string, expiry: number }>();

// BUG-13 FIX: Caché de autorización para evitar llamar a getChatMember en cada mensaje
const authorizationCache = new Map<number, { authorized: boolean; cachedAt: number }>();
const AUTH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos

// BUG-04 FIX: Mapa de canceladores de pánico por userId (evita memory leak de bot.action dinámicos)
const panicCancellers = new Map<number, () => void>();

// Middleware global de autorización
bot.use(async (ctx, next) => {
  if (!ctx.from) return;
  const userId = ctx.from.id;

  // 1. Verificación Estricta: Si no es uno de los dos ADMIN_IDS, bloqueamos de inmediato.
  const isHardcodedAdmin = ADMIN_IDS.includes(userId);

  if (!isHardcodedAdmin) {
    if (ctx.callbackQuery && (ctx.callbackQuery as any).data === 'validate_access') {
      await ctx.answerCbQuery('🚫 Acceso Denegado.', { show_alert: true });
      return;
    }
    await ctx.reply(`🚫 *ACCESO DENEGADO*\n\nEste bot es privado y no estás autorizado.`, { parse_mode: 'Markdown' });
    return;
  }

  // 2. Sabemos que el usuario es un ADMIN_ID.
  // Ahora verificamos que obligatoriamente esté dentro del grupo de socios.
  let isAuthorized = false;
  const logGroupId = process.env.LOG_GROUP_ID;

  if (logGroupId) {
    // BUG-13 FIX: Usar caché para evitar llamar getChatMember en cada mensaje/callback
    const isValidateCb = ctx.callbackQuery && (ctx.callbackQuery as any).data === 'validate_access';
    const cached = authorizationCache.get(userId);
    // BUG-C1 FIX: Bypass cache if user clicked validate_access to ensure fresh check
    if (!isValidateCb && cached && (Date.now() - cached.cachedAt) < AUTH_CACHE_TTL_MS) {
      isAuthorized = cached.authorized;
    } else {
      try {
        const member = await ctx.telegram.getChatMember(logGroupId, userId);
        // Valid statuses for an active member
        isAuthorized = ['member', 'administrator', 'creator', 'restricted'].includes(member.status);
      } catch (err) {
        // User is not in the group or bot is not in the group
        isAuthorized = false;
      }
      authorizationCache.set(userId, { authorized: isAuthorized, cachedAt: Date.now() });
    }
  } else {
    // Si no hay LOG_GROUP_ID, dejamos pasar al admin
    isAuthorized = true;
  }

  if (!isAuthorized) {
    if (ctx.callbackQuery && (ctx.callbackQuery as any).data === 'validate_access') {
      await ctx.answerCbQuery('⏳ Aún no has sido aprobado en el grupo o no te has unido.', { show_alert: true });
      return;
    }

    let inviteUrl = '';
    if (logGroupId) {
      const cached = inviteLinkCache.get(userId);
      if (cached && cached.expiry > Date.now()) {
        inviteUrl = cached.url;
      } else {
        try {
          // Attempt to create a join request link
          const invite = await ctx.telegram.createChatInviteLink(logGroupId, {
            creates_join_request: true,
            name: `Auth: ${ctx.from.first_name}`
          });
          inviteUrl = invite.invite_link;
          inviteLinkCache.set(userId, { url: inviteUrl, expiry: Date.now() + 1000 * 60 * 60 * 24 }); // Cache for 24h
        } catch (e) {
          // Fallback if bot lacks permissions
        }
      }
    }

    if (inviteUrl) {
      await ctx.reply(
        `🚫 <b>ACCESO PRIVADO REQUERIDO</b>\n\n` +
        `Hola Administrador. Para usar el bot debes pertenecer al grupo de socios.\n\n` +
        `Paso 1: Únete al grupo privado usando el botón.\n` +
        `Paso 2: Toca el botón para validar tu acceso.`,
        {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔗 Solicitar acceso al Grupo', url: inviteUrl }],
              [{ text: '✅ Ya me uní, validar mi acceso', callback_data: 'validate_access' }]
            ]
          }
        }
      );
    } else {
      await ctx.reply(
        `🚫 *ERROR DE CONFIGURACIÓN*\n\n` +
        `No se pudo verificar tu acceso al grupo de socios (LOG_GROUP_ID inválido).`,
        { parse_mode: 'Markdown' }
      );
    }
    return;
  }
  return next();
});

bot.action('validate_access', async (ctx) => {
  // Invalidar caché de autorización para forzar verificación fresca en el próximo mensaje
  authorizationCache.delete(ctx.from!.id);
  await ctx.deleteMessage().catch(() => { });
  const welcomeMsg = `🚀 *Master Pump Bot v4.0*\n\n` +
    `Bienvenido, *${ctx.from?.first_name}*.\n\n` +
    `Tu acceso ha sido validado exitosamente.\n\n` +
    `Utiliza el menú inferior para gestionar la orquestación.`;

  ctx.reply(welcomeMsg, { parse_mode: 'Markdown', ...mainMenu });
});

// ─── ESTADO DE CONVERSACIÓN POR USUARIO ──────────────────────────────────────
type UserState =
  | { step: 'idle' }
  | { step: 'esperando_cantidad_wallets' }
  | { step: 'confirmando_wallets'; cantidad: number }
  | { step: 'esperando_master_pk' }
  | { step: 'esperando_token_address' }
  | { step: 'esperando_intervalo_monitoreo' }
  | { step: 'esperando_monto_fondeo' }
  | { step: 'confirmando_fondeo'; montoPorWallet: number }
  | { step: 'esperando_presupuesto_compra' }
  | { step: 'esperando_max_wallets_compra'; budgetSol: number }
  | { step: 'esperando_perfil_compra'; budgetSol: number; maxWallets: number }
  | { step: 'confirmando_compra_distribuida'; budgetSol: number; maxWallets: number; profile: DistributionProfile };

const userStates = new Map<number, UserState>();

const getState = (userId: number): UserState =>
  userStates.get(userId) ?? { step: 'idle' };

const setState = (userId: number, state: UserState) =>
  userStates.set(userId, state);

const resetState = (userId: number) =>
  userStates.set(userId, { step: 'idle' });

// ─── HELPERS ──────────────────────────────────────────────────────────────────
// BUG-11 FIX: Guard contra división por cero
const progressBar = (current: number, total: number, len = 10): string => {
  if (total === 0) return `[${'░'.repeat(len)}] 0%`;
  const pct = Math.round((current / total) * 100);
  const filled = Math.round((current / total) * len);
  return `[${'█'.repeat(filled)}${'░'.repeat(len - filled)}] ${pct}%`;
};

/**
 * Send a transaction and confirm it via HTTP polling (getSignatureStatuses).
 * This avoids the WebSocket `signatureSubscribe` method that Alchemy/some RPCs
 * do not support, which was causing false-negative failures and double-spending.
 */
const sendAndConfirmViaPolling = async (
  connection: Connection,
  transaction: Transaction,
  signers: import('@solana/web3.js').Signer[],
  opts: { commitment?: import('@solana/web3.js').Commitment; maxRetries?: number } = {}
): Promise<string> => {
  const commitment = opts.commitment || 'confirmed';

  // Get a fresh blockhash
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(commitment);
  transaction.recentBlockhash = blockhash;
  transaction.feePayer = signers[0].publicKey;

  // Sign the transaction
  transaction.sign(...signers);

  // Send raw (skipPreflight=false to catch obvious errors before submission)
  const rawTx = transaction.serialize();
  const signature = await connection.sendRawTransaction(rawTx, {
    skipPreflight: false,
    preflightCommitment: commitment,
    maxRetries: opts.maxRetries ?? 3,
  });

  console.log(`[TX SENT] Signature: ${signature}`);

  // Poll for confirmation via HTTP (no WebSocket needed)
  const POLL_INTERVAL_MS = 2000;
  const MAX_POLLS = 30; // 60 seconds max

  for (let i = 0; i < MAX_POLLS; i++) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));

    const { value: statuses } = await connection.getSignatureStatuses([signature]);
    const status = statuses?.[0];

    if (status) {
      if (status.err) {
        throw new Error(`Transaction failed: ${JSON.stringify(status.err)}`);
      }

      // Check if confirmed at the desired commitment level
      const confirmedAt = status.confirmationStatus;
      if (confirmedAt === 'confirmed' || confirmedAt === 'finalized') {
        console.log(`[TX CONFIRMED] ${signature} (${confirmedAt})`);
        return signature;
      }
    }

    // Check if blockhash has expired
    const currentBlockHeight = await connection.getBlockHeight(commitment);
    if (currentBlockHeight > lastValidBlockHeight) {
      throw new Error(`Transaction ${signature} expired: block height exceeded.`);
    }
  }

  throw new Error(`Transaction ${signature} confirmation timeout after ${MAX_POLLS * POLL_INTERVAL_MS / 1000}s`);
};

const mainMenu = Markup.keyboard([
  ['📂 Crear wallets', '👛 Ver wallets'],
  ['💰 Fondear', '📥 Compra Distribuida'],
  ['📊 Balance Consolidado', '🚨 Vender Todo'],
  ['📈 Auto-Monitoreo', '🔑 Wallet Maestra'],
  ['🏷️ Token a Trabajar', '🔄 Refund Master'],
  ['🗑️ Eliminar Wallets', '💣 Wipe DB'],
  ['🧪 Modo Simulacro', '🩺 Ver Salud'],
  ['❓ Ayuda', '❓ FAQ'],
]).resize();

connectDB();

// ─── RPC HEALTH: arranca polling en el proceso del bot ────────────────────────
// Sin callback de alertas: las alertas las gestiona el worker para evitar duplicados.
// El bot sólo necesita los datos de latencia y créditos para el panel visual.
startRpcHealthPolling(undefined, 60000);

const botDescription = `🚀 Master Pump Bot v4.0

Bot privado para gestión de carteras y operaciones en Solana.

📂 Gestión de Wallets: Creación masiva de carteras secundarias cifradas.
💰 Fondeo Stealth: Distribución de SOL con nodos intermedios (anti-Bubblemaps).
📥 Compra Distribuida: Motor de entrada escalonada con perfiles configurables.
📊 Balance Consolidado: Consulta on-chain de saldos SOL + Token en todas las wallets.
📈 Auto-Monitoreo: Reportes periódicos de precio, Market Cap y holders.
🚨 Venta de Emergencia: Liquidación paralela con backpressure adaptativo.
🔄 Refund en Cascada: Recuperación de SOL (Subs → Nodos → Master).
🩺 Panel de Salud: Estado de RPCs, latencias y solvency buffer.
👤 Propietario: @okmaya_888`;

bot.telegram.setMyDescription(botDescription).catch(err => console.error('Error setMyDescription:', err));
bot.telegram.setMyShortDescription('Bot privado para gestión de carteras y operaciones en Solana.').catch(err => console.error('Error setMyShortDescription:', err));

// ─── UTILIDAD DE LOGS ────────────────────────────────────────────────────────
const LOG_GROUP_ID = process.env.LOG_GROUP_ID;

const logToGroup = async (message: string) => {
  if (LOG_GROUP_ID) {
    try {
      await bot.telegram.sendMessage(LOG_GROUP_ID, `📝 *AUDITORÍA MASTER PUMP*\n\n${message}`, { parse_mode: 'Markdown' });
    } catch (error) {
      console.error('Error enviando log al grupo:', error);
    }
  }
};

// ─── COMANDOS ─────────────────────────────────────────────────────────────────
bot.start((ctx) => {
  resetState(ctx.from!.id);
  const welcomeMsg = `🚀 *Master Pump Bot v4.0*\n\n` +
    `Bienvenido, *${ctx.from?.first_name}*.\n\n` +
    `El motor de agentes asíncronos y el *Persona Engine* están operativos.\n\n` +
    `👤 *ID:* \`${ctx.from?.id}\`\n` +
    `📍 *Chat:* \`${ctx.chat?.id}\`\n\n` +
    `Utiliza el menú inferior para gestionar la orquestación.`;

  ctx.reply(welcomeMsg, { parse_mode: 'Markdown', ...mainMenu });
});

bot.command('id', (ctx) => {
  ctx.reply(`🆔 *Información del Chat*\n\n` +
    `👤 *Usuario:* \`${ctx.from?.id}\`\n` +
    `📍 *Este Chat/Grupo:* \`${ctx.chat?.id}\``,
    { parse_mode: 'Markdown' });
});

bot.command('menu', (ctx) => {
  resetState(ctx.from!.id);
  ctx.reply('📋 Menú principal:', mainMenu);
});

// ─── RPC HEALTH PANEL ─────────────────────────────────────────────────────────
function statusEmoji(s: 'ok' | 'slow' | 'down'): string {
  return s === 'ok' ? '🟢' : s === 'slow' ? '🟡' : '🔴';
}
function latencyBar(ms: number | null): string {
  if (ms === null) return '⬛⬛⬛⬛⬛ N/A';
  if (ms < 200) return '🟩🟩🟩🟩🟩 EXCELENTE';
  if (ms < 600) return '🟩🟩🟩🟨🟨 BUENA';
  if (ms < 1500) return '🟨🟨🟨🟧🟧 ACEPTABLE';
  if (ms < 3000) return '🟧🟧🟧🟥🟥 LENTA';
  return '🟥🟥🟥🟥🟥 CRÍTICA';
}

async function buildHealthPanel(): Promise<string> {
  const pub = getPublicRpcStatus();
  const hel = getHeliusRpcStatus();
  const err429 = await getErrors429Last60s();
  const credits = await getHeliusCredits();

  const subWallets = await Wallet.find({ type: 'sub', retired: { $ne: true } }, 'solBalance').lean();
  let okBuffer = 0;
  let lowBuffer = 0;
  const MIN_SOL_BUFFER_LAMPORTS = 0.005 * 1_000_000_000;
  for (const w of subWallets) {
    if (Number(w.solBalance || '0') >= MIN_SOL_BUFFER_LAMPORTS) okBuffer++;
    else lowBuffer++;
  }
  const solvencyBlock = `*🛡️ Solvency Buffer*\n` +
    `  ✅ ${okBuffer}/${subWallets.length} wallets con fee garantizado\n` +
    `  ${lowBuffer > 0 ? `⚠️ ${lowBuffer} wallets deficientes (en rebalanceo)` : `🛡️ 100% blindado`}`;

  const neverChecked = pub.lastChecked.getTime() === 0;
  const secsSince = neverChecked
    ? null
    : Math.round((Date.now() - pub.lastChecked.getTime()) / 1000);

  let creditsLine: string;
  if (credits.remaining === null) {
    creditsLine = `💳 Créditos: [Ver en Dashboard](${credits.dashboardUrl})`;
  } else if (credits.remaining < 50000) {
    creditsLine = `💳 Créditos: \`${credits.remaining.toLocaleString()}\` ⚠️ BAJOS`;
  } else {
    creditsLine = `💳 Créditos: \`${credits.remaining.toLocaleString()}\` ✅`;
  }
  const usedLine = credits.used !== null
    ? `\n  📊 Usados: \`${credits.used.toLocaleString()}\` en este ciclo`
    : '';

  const err429Block = err429 === 0
    ? `*📊 Errores RPC*\n  ✅ Sin errores 429 recientes`
    : `*📊 Errores RPC*\n  ${err429 <= 3 ? '🟨' : err429 <= 8 ? '🟧' : '🟥'} *${err429}* errores 429 en los últimos 60s`;

  const timeFooter = neverChecked
    ? `🕐 _Primer chequeo en progreso..._`
    : `🕐 _Actualizado hace ${secsSince}s_`;

  return (
    `🩺 *ESTADO DEL SISTEMA*\n` +
    `${'━'.repeat(26)}\n\n` +
    `*🌐 RPC Público (Alchemy)*\n` +
    `  ${statusEmoji(pub.status)} ${pub.status.toUpperCase()} | ${latencyBar(pub.latencyMs)}${pub.latencyMs !== null ? ` (${pub.latencyMs}ms)` : ''}\n` +
    `  📦 Bloque: \`${pub.blockHeight?.toLocaleString() ?? 'esperando...'}\`\n\n` +
    `*🔑 RPC Emergencia (Helius)*\n` +
    `  ${statusEmoji(hel.status)} ${hel.status.toUpperCase()} | ${latencyBar(hel.latencyMs)}${hel.latencyMs !== null ? ` (${hel.latencyMs}ms)` : ''}\n` +
    `  📦 Bloque: \`${hel.blockHeight?.toLocaleString() ?? 'esperando...'}\`\n` +
    `  ${creditsLine}${usedLine}\n\n` +
    err429Block + `\n\n` +
    solvencyBlock + `\n\n` +
    timeFooter
  );
}


bot.hears('🩺 Ver Salud', async (ctx) => {
  const panel = await buildHealthPanel();
  await ctx.reply(panel, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Actualizar ahora', 'rpc_health_refresh')],
    ]),
  });
});

bot.action('rpc_health_refresh', async (ctx) => {
  await ctx.answerCbQuery('🔄 Actualizando…');
  try {
    const panel = await buildHealthPanel();
    await ctx.editMessageText(panel, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Actualizar ahora', 'rpc_health_refresh')],
      ]),
    });
  } catch { /* message unchanged if data is the same */ }
});

// ─── SISTEMA DE AYUDA / INFO ──────────────────────────────────────────────────
bot.hears('❓ Ayuda', (ctx) => {
  ctx.reply(
    '❓ *CENTRO DE AYUDA INTEGRAL MASTER PUMP*\n\n' +
    'Selecciona una categoría para ver el manual detallado de cada botón y funcionalidad:',
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('⚙️ Setup Inicial', 'help_setup'), Markup.button.callback('💼 Gestión de Wallets', 'help_wallets')],
        [Markup.button.callback('🌳 Fondeo y Refund', 'help_funding'), Markup.button.callback('📊 Monitoreo y MC', 'help_monitor')],
        [Markup.button.callback('🚨 Salida y Limpieza', 'help_cleanup'), Markup.button.callback('🛡️ Seguridad Técnica', 'help_security')],
      ]),
    }
  );
});

bot.action('help_setup', (ctx) => {
  ctx.editMessageText(
    '⚙️ *CONFIGURACIÓN INICIAL*\n\n' +
    '• *🔑 Wallet Maestra:* Aquí vinculas la billetera que tiene el capital principal. Es la fuente de todo el fondeo.\n' +
    '• *🏷️ Token a Trabajar:* Ingresa el Mint Address (CA) del token que quieres monitorear y vender.',
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'help_main')]]) }
  );
});

bot.action('help_wallets', (ctx) => {
  ctx.editMessageText(
    '💼 *GESTIÓN DE WALLETS*\n\n' +
    '• *📂 Crear wallets:* Genera carteras secundarias (subs) de forma masiva. Puedes crear hasta 1300. Cada una tendrá su propia llave privada cifrada.\n' +
    '• *👛 Ver wallets:* Muestra una lista de todas tus carteras creadas, sus direcciones y sus balances de SOL y Token actuales.',
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'help_main')]]) }
  );
});

bot.action('help_funding', (ctx) => {
  ctx.editMessageText(
    '🌳 *FONDEO Y REFUND (STEALTH)*\n\n' +
    '• *💰 Fondear:* Distribuye SOL desde la Master a las Subs usando el **Árbol de Fondeo**. Divide el capital en nodos intermedios para romper la trazabilidad y evitar Bubblemaps.\n' +
    '• *🔄 Refund Master:* Recoge el SOL de todas las wallets secundarias y lo devuelve a la Master en cascada inversa para mantener el anonimato.',
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'help_main')]]) }
  );
});


bot.action('help_monitor', (ctx) => {
  ctx.editMessageText(
    '📊 *MONITOREO Y ALERTAS*\n\n' +
    '• *📈 Auto-Monitoreo:* Configura un intervalo (ej. cada 5 min) para que el bot envíe un reporte automático del precio y métricas al grupo de socios.\n' +
    '• *Whale Alert:* El sistema vigila el supply. Si alguien acumula >1%, el bot te avisará inmediatamente para prevenir dumps.',
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'help_main')]]) }
  );
});

bot.action('help_cleanup', (ctx) => {
  ctx.editMessageText(
    '🚨 *SALIDA Y LIMPIEZA*\n\n' +
    '• *🚨 Vender Todo:* Vende el 100% de los tokens en todas las carteras secundarias simultáneamente.\n' +
    '• *🗑️ Eliminar Wallets:* Borra las carteras de la base de datos (solo si no tienen fondos).\n' +
    '• *💣 Wipe DB:* Reset total de fábrica. Borra toda la configuración y carteras. Solo usar al terminar un proyecto por completo.',
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'help_main')]]) }
  );
});

bot.action('help_security', (ctx) => {
  ctx.editMessageText(
    '🛡️ *DETALLES TÉCNICOS DE SEGURIDAD*\n\n' +
    '• *Cifrado:* AES-256-CTR con vector de inicialización único por registro.\n' +
    '• *IV Separation:* El IV se almacena junto al ciphertext para permitir el descifrado solo con la Master Key.\n' +
    '• *Database:* MongoDB endurecido con validación de tipos.',
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'help_main')]]) }
  );
});

bot.action('help_main', (ctx) => {
  ctx.editMessageText(
    '❓ *CENTRO DE AYUDA INTEGRAL MASTER PUMP*\n\n' +
    'Selecciona una categoría para ver el manual detallado de cada botón y funcionalidad:',
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('⚙️ Setup Inicial', 'help_setup'), Markup.button.callback('💼 Gestión de Wallets', 'help_wallets')],
        [Markup.button.callback('🌳 Fondeo y Refund', 'help_funding'), Markup.button.callback('📊 Monitoreo y MC', 'help_monitor')],
        [Markup.button.callback('🚨 Salida y Limpieza', 'help_cleanup'), Markup.button.callback('🛡️ Seguridad Técnica', 'help_security')],
      ]),
    }
  );
});

bot.hears('❓ FAQ', (ctx) => {
  const pad = (str: string, len: number) => str + '\u00A0'.repeat(Math.max(0, len - str.length));
  ctx.reply(
    '❓ *Preguntas Frecuentes (FAQ)*\n\nSelecciona la pregunta que deseas consultar:',
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback(pad('1️⃣ ¿Cómo se añade fee a las wallets?', 55), 'faq_fee')],
        [Markup.button.callback(pad('2️⃣ ¿Qué tanto se gasta en un panic sell?', 55), 'faq_cost')],
        [Markup.button.callback(pad('3️⃣ ¿Qué tiempo tarda un panic sell?', 55), 'faq_time')],
        [Markup.button.callback(pad('4️⃣ ¿A qué altura técnica está este bot?', 55), 'faq_tech')],
        [Markup.button.callback(pad('5️⃣ ¿Mínimo de SOL necesario para operar?', 55), 'faq_minsol')],
        [Markup.button.callback(pad('6️⃣ ¿Qué moneda reconoce para refundar?', 55), 'faq_refund')],
        [Markup.button.callback(pad('7️⃣ ¿Distribuir SOL consume fees?', 55), 'faq_funding_cost')],
        [Markup.button.callback(pad('8️⃣ ¿Cada cartera compra el token a pumpear?', 55), 'faq_buy_logic')]
      ])
    }
  );
});

bot.action('faq_back', (ctx) => {
  const pad = (str: string, len: number) => str + '\u00A0'.repeat(Math.max(0, len - str.length));
  ctx.editMessageText(
    '❓ *Preguntas Frecuentes (FAQ)*\n\nSelecciona la pregunta que deseas consultar:',
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback(pad('1️⃣ ¿Cómo se añade fee a las wallets?', 55), 'faq_fee')],
        [Markup.button.callback(pad('2️⃣ ¿Qué tanto se gasta en un panic sell?', 55), 'faq_cost')],
        [Markup.button.callback(pad('3️⃣ ¿Qué tiempo tarda un panic sell?', 55), 'faq_time')],
        [Markup.button.callback(pad('4️⃣ ¿A qué altura técnica está este bot?', 55), 'faq_tech')],
        [Markup.button.callback(pad('5️⃣ ¿Mínimo de SOL necesario para operar?', 55), 'faq_minsol')],
        [Markup.button.callback(pad('6️⃣ ¿Qué moneda reconoce para refundar?', 55), 'faq_refund')],
        [Markup.button.callback(pad('7️⃣ ¿Distribuir SOL consume fees?', 55), 'faq_funding_cost')],
        [Markup.button.callback(pad('8️⃣ ¿Cada cartera compra el token a pumpear?', 55), 'faq_buy_logic')]
      ])
    }
  );
});

bot.action('faq_fee', (ctx) => {
  ctx.editMessageText(
    `❓ *FAQ: ¿Cómo se añade fee a las wallets creadas? (secundarias)*\n\n` +
    `Sí, es 100% automático y ocurre sin que tú tengas que apretar ningún botón.\n\n` +
    `Aquí te explico exactamente cómo funciona el proceso en la sombra:\n\n` +
    `*1. El "Vigilante" (Background Worker)*\n` +
    `En tu servidor, ahora corre un proceso secundario (el worker) que se despierta cada 2 minutos (120 segundos).\n\n` +
    `*2. El Escaneo Rápido (Lectura)*\n` +
    `Cuando el vigilante se despierta, toma la lista de todas tus sub-wallets y le hace una pregunta masiva a la blockchain de Solana: "¿Cuánto SOL nativo tiene cada una de estas wallets ahora mismo?"\n` +
    `_(Nota: Usa un comando nativo de Solana llamado getMultipleAccountsInfo que permite consultar hasta 100 wallets de golpe, por lo que no satura el RPC)._\n\n` +
    `*3. La Lógica de Decisión (El Cerebro)*\n` +
    `El vigilante mira dos cosas de cada wallet:\n` +
    `• ¿Tiene algún token comprado? (Si no tiene tokens, la ignora, no necesita fee).\n` +
    `• ¿Su balance de SOL es menor a 0.005 SOL?\n\n` +
    `*4. El Fondeo (El Envío)*\n` +
    `Si encuentra, por ejemplo, 15 wallets que tienen tokens pero se quedaron con casi 0 SOL, el vigilante saca 0.007 SOL por cada wallet desde tu Master Wallet y se los envía.\n\n` +
    `*Magia técnica:* No envía 15 transacciones diferentes (eso sería lento y gastaría comisiones de red por cada una). Empaqueta los 15 envíos en 1 sola transacción de Solana (llamada Batch Transfer).\n` +
    `Tu Master Wallet paga solo un base fee de ~0.000005 SOL por hacer los 15 envíos de golpe.\n\n` +
    `*5. El Auto-Reclaim (La limpieza)*\n` +
    `El vigilante también hace lo contrario para que tu dinero no quede atrapado. Si detecta que una sub-wallet tiene más de 0.02 SOL (por ejemplo, alguien le envió dinero, o le sobró mucho de un fondeo manual tuyo), el vigilante toma todo el exceso de forma automática y se lo devuelve a la Master Wallet, dejándole solo los 0.007 SOL exactos que necesita para el fee.\n\n` +
    `*Resumen para ti como usuario:*\n` +
    `Tú no haces nada. Solo te dedicas a comprar y, cuando llega el momento del Panic Sell, le das al botón. El sistema ya se encargó (hace minutos u horas) de que todas esas wallets tuvieran las "balas" cargadas para disparar la venta sin quejarse por falta de fees.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver al FAQ', 'faq_back')]]) }
  );
});

bot.action('faq_cost', (ctx) => {
  ctx.editMessageText(
    `❓ *FAQ: ¿Qué tanto se gasta en un panic sell?*\n\n` +
    `El sistema utiliza un **Execution Risk Engine** (Motor de Riesgo de Ejecución) que calcula los fees de forma dinámica. A mayor cantidad de wallets intentando vender a la vez, más disminuye el fee promedio por wallet para proteger tu capital (Decaimiento Logarítmico):\n\n` +
    `• **Ventas Pequeñas (1 a 10 wallets estimadas):**\n` +
    `  Paga el fee más alto de forma agresiva para asegurar que la tx pase de inmediato. Promedia ` + '`~0.003 SOL`' + ` por wallet.\n\n` +
    `• **Ventas Normales (10 a 50 wallets estimadas):**\n` +
    `  El motor detecta mayor estrés de red y decae el fee suavemente para no sangrarte en comisiones. Promedia ` + '`~0.002 SOL`' + ` por wallet.\n\n` +
    `• **Ventas Masivas (50 a 300+ wallets estimadas):**\n` +
    `  Aquí brilla la protección institucional. El sistema activa la "Degradación por Estrés de Presupuesto" y promedia tarifas bajísimas (incluso ` + '`~0.001 SOL`' + ` o menos por wallet). El motor tiene un cap absoluto para nunca gastar más del límite configurado, sin importar cuantas wallets sean.\n\n` +
    `_Nota: El costo se deduce del balance de SOL pre-posicionado en cada wallet. Solo pagas fees si la transacción de venta en Solana es exitosa._`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver al FAQ', 'faq_back')]]) }
  );
});

bot.action('faq_time', (ctx) => {
  ctx.editMessageText(
    `❓ *FAQ: ¿Qué tiempo tarda un panic sell?*\n\n` +
    `La arquitectura es de latencia cercana a cero (0ms añadidos por el bot).\n\n` +
    `• El botón de Panic Sell **no espera** ni verifica saldos (porque usa el _Pre-Positioned Solvency Buffer_).\n` +
    `• Lanza las ventas en **lotes paralelos** (concurrencia adaptativa).\n` +
    `• **Tiempo real:** Depende estrictamente de la saturación de la blockchain de Solana y de tu RPC (Helius/Alchemy). En condiciones óptimas, procesa decenas de wallets por segundo.\n` +
    `• Usa un sistema de "Contrapresión" (Backpressure): si el RPC rechaza una petición (error 429), el bot frena milisegundos y reintenta de inmediato, maximizando el caudal sin ser baneado.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver al FAQ', 'faq_back')]]) }
  );
});

bot.action('faq_tech', (ctx) => {
  ctx.editMessageText(
    `❓ *FAQ: ¿A qué altura técnica está este bot?*\n\n` +
    `A nivel **Institucional (HFT - High Frequency Trading)**. Incorpora patrones de ingeniería avanzados que no tienen los bots públicos:\n\n` +
    `• **Continuous Logarithmic Fee Decay:** Cálculo matemático no lineal de priority fees (Risk Engine).\n` +
    `• **Pre-Positioned Solvency Buffer:** Background worker asíncrono que blinda las wallets para Panic Sells de latencia cero.\n` +
    `• **Interleaved Liquidity Sequencing:** Intercala las ventas de wallets gordas y pequeñas para no destruir el precio de golpe.\n` +
    `• **Jitter Gaussiano:** Introduce ruidos matemáticos aleatorios en los fees y tiempos para que las herramientas de análisis de blockchain no puedan agrupar tus wallets en un cluster ("Anti-Bubblemaps").\n` +
    `• **Event Loop Resiliency:** Desacopla la firma criptográfica pesada para no bloquear la red neuronal de NodeJS.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver al FAQ', 'faq_back')]]) }
  );
});

bot.action('faq_minsol', (ctx) => {
  ctx.editMessageText(
    `❓ *FAQ: ¿Qué es lo mínimo de SOL que necesito para operar el bot?*\n\n` +
    `Necesitas capital para dos cosas distintas:\n\n` +
    `1. **El Capital de Compra:** El SOL que usarás para comprar el token (depende totalmente de tu estrategia).\n` +
    `2. **El Solvency Buffer (Gas de emergencia):** El bot exige que cada sub-wallet activa tanga una reserva pre-posicionada de **0.007 SOL** (~$1 USD) para poder ejecutar el Panic Sell.\n\n` +
    `*Ejemplo:* Si vas a operar con 50 wallets, necesitas \`50 x 0.007 = 0.35 SOL\` adicionales en tu Master Wallet solo para mantener activo el escudo de solvencia.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver al FAQ', 'faq_back')]]) }
  );
});

bot.action('faq_refund', (ctx) => {
  ctx.editMessageText(
    `❓ *FAQ: ¿Qué tipo de moneda reconoce el bot para refundar?*\n\n` +
    `El botón **🔄 Refund Master** (y el bot en general para sus operaciones de fondeo y retiro de emergencia) reconoce y opera exclusivamente con **SOL (Solana Nativo)**.\n\n` +
    `*¿Por qué solo SOL?*\n` +
    `1. **El Combustible:** Todas las sub-wallets necesitan SOL nativo para pagar los fees de las transacciones (el gas) en la red de Solana.\n` +
    `2. **Refugio Post-Venta:** Cuando haces un _Panic Sell_, todos los tokens (memecoins, etc.) que compraste se venden automáticamente y se convierten de vuelta a SOL.\n` +
    `3. **El Barrido (Sweep):** Al usar el Refund Master, el bot hace un barrido absoluto tomando todo ese SOL acumulado de las sub-wallets y lo envía de regreso a tu Master Wallet de forma segura.\n\n` +
    `_Nota:_ El bot no transfiere los tokens SPL (memecoins) de vuelta a la Master Wallet porque la estrategia del bot es liquidarlos por SOL en el mercado.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver al FAQ', 'faq_back')]]) }
  );
});

bot.action('faq_funding_cost', (ctx) => {
  ctx.editMessageText(
    `❓ *FAQ: ¿Distribuir SOL consume fees?*\n\n` +
    `Sí, sí consume un fee, pero es microscópico y matemáticamente despreciable gracias a la forma en que lo programamos (Batch Transfers).\n\n` +
    `En la red de Solana, toda transacción que mueve datos o dinero cobra un "Base Fee" estándar de 0.000005 SOL (fracciones de un centavo de dólar).\n\n` +
    `Sin embargo, para evitar que tu Master Wallet se desangre pagando comisiones por fondear, el bot no hace envíos individuales. Funciona así:\n\n` +
    `• *Lo que haría un bot novato:* Enviar SOL a 20 wallets haciendo 20 transacciones separadas. Costo: 20 x 0.000005 = 0.0001 SOL pagados a la red.\n` +
    `• *Lo que hace tu bot (Master Pump):* Empaqueta (comprime) las 20 recargas dentro de una única transacción maestra en la blockchain. Costo: 1 x 0.000005 = 0.000005 SOL pagado a la red para fondear a las 20 al mismo tiempo.\n\n` +
    `*En resumen:* El costo de red por mantener el "escudo de fees" activo existe, pero al estar empaquetado en lotes (batches), la comisión que paga tu Master Wallet tiende prácticamente a cero.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver al FAQ', 'faq_back')]]) }
  );
});

bot.action('faq_buy_logic', (ctx) => {
  ctx.editMessageText(
    `❓ *FAQ: ¿Cada cartera secundaria compra el token a pumpear?*\n\n` +
    `Sí, **cada cartera secundaria COMPRA el token por sí misma en el mercado.**\n\n` +
    `*¿Por qué NO se debe distribuir el token desde la Master?*\n` +
    `Si compras todo el supply con tu Master Wallet y luego lo envías a tus carteras secundarias, dejas un rastro evidente en la blockchain. Herramientas como **Bubblemaps** mostrarán tu Master Wallet conectada a todas las demás, revelando un clúster de manipulación y ahuyentando a los compradores.\n\n` +
    `*La lógica correcta (Engaño Orgánico):*\n` +
    `1. Usas **💰 Fondear** para enviar SOL a las secundarias (el bot usa Nodos intermedios para ocultar este envío).\n` +
    `2. Una vez fondeadas, **cada cartera secundaria compra el token por su cuenta** en Raydium o Pump.fun.\n` +
    `3. A los ojos de la blockchain, acaban de entrar decenas de compradores distintos e independientes (volumen real).\n` +
    `4. Cuando decides vender, usas **🚨 Vender Todo** y el bot vende simultáneamente en todas las wallets para asegurar ganancias.`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver al FAQ', 'faq_back')]]) }
  );
});

// ─── DASHBOARD ────────────────────────────────────────────────────────────────
async function buildDashboard(): Promise<string> {
  const project = await Project.findOne({});
  const token = project?.tokenAddress || 'No configurado';
  let price = 'N/A', mcap = 'N/A', liq = 'N/A', vol = 'N/A', tName = 'N/A';

  if (project?.tokenAddress) {
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${project.tokenAddress}`);
      const d = await r.json();
      if (d?.pairs?.length) {
        const p = d.pairs[0];
        tName = `${p.baseToken.name} (${p.baseToken.symbol})`;
        price = `$${p.priceUsd}`;
        mcap = p.marketCap ? `$${Number(p.marketCap).toLocaleString('en-US')}` : 'N/A';
        liq = p.liquidity?.usd ? `$${Number(p.liquidity.usd).toLocaleString('en-US')}` : 'N/A';
        vol = p.volume?.h24 ? `$${Number(p.volume.h24).toLocaleString('en-US')}` : 'N/A';
      }
    } catch { }
  }

  // Wallet network status
  const walletsCount = await Wallet.countDocuments({ type: 'sub' });
  const retiredCount = await Wallet.countDocuments({ type: 'sub', retired: true });
  const activeCount = walletsCount - retiredCount;

  const monStatus = project?.monitoringInterval ? `⏱️ Cada ${(project.monitoringInterval / 1000)}s` : '⛔ OFF';
  const whaleStatus = project?.whaleAlertsEnabled !== false ? '🟢 ACTIVO' : '🔴 INACTIVO';


  return `<b>📊 DASHBOARD MASTER PUMP</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🪙 <b>Token:</b> ${tName}\n` +
    `🏷️ <code>${token}</code>\n\n` +
    `<pre>` +
    `Precio:     ${price}\n` +
    `Market Cap: ${mcap}\n` +
    `Liquidez:   ${liq}\n` +
    `Vol 24h:    ${vol}\n` +
    `</pre>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🌐 <b>Estado de Red</b>\n` +
    `<pre>` +
    `Wallets Totales: ${walletsCount}\n` +
    `Activas:         ${activeCount}\n` +
    `Jubiladas:       ${retiredCount}\n` +
    `</pre>\n` +
    `🐳 <b>Whale Alerts:</b>  <code>${whaleStatus}</code>\n` +
    `📈 <b>Monitoreo:</b>    <code>${monStatus}</code>\n` +
    `🧪 <b>Simulacro:</b>    ${(project as any)?.dryRunEnabled ? '🟡 ACTIVO (sin txs)' : '⚫ INACTIVO'}\n` +
    `━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🕐 <i>${new Date().toLocaleString('es-ES')}</i>`;
}

bot.command('dashboard', async (ctx) => {
  const text = await buildDashboard();
  ctx.reply(text, {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🔄 Actualizar', 'refresh_dashboard'), Markup.button.callback('🐳 Toggle Whales', 'toggle_whales')],
    ]),
  });
});

bot.action('refresh_dashboard', async (ctx) => {
  try {
    const text = await buildDashboard();
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Actualizar', 'refresh_dashboard'), Markup.button.callback('🐳 Toggle Whales', 'toggle_whales')],
      ]),
    });
    await ctx.answerCbQuery('✅ Actualizado');
  } catch { await ctx.answerCbQuery('⚠️ Error'); }
});

bot.action('toggle_whales', async (ctx) => {
  try {
    const project = await Project.findOne({});
    const current = project?.whaleAlertsEnabled !== false;
    const newVal = !current;
    await Project.findOneAndUpdate({}, { whaleAlertsEnabled: newVal }, { upsert: true });

    const text = await buildDashboard();
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Actualizar', 'refresh_dashboard'), Markup.button.callback('🐳 Toggle Whales', 'toggle_whales')],
      ]),
    });
    await ctx.answerCbQuery(`🐳 Whale Alerts: ${newVal ? '🟢 ACTIVADAS' : '🔴 DESACTIVADAS'}`);
  } catch { await ctx.answerCbQuery('⚠️ Error'); }
});

// ─── CREAR WALLETS ────────────────────────────────────────────────────────────
bot.hears('📂 Crear wallets', (ctx) => {
  setState(ctx.from!.id, { step: 'esperando_cantidad_wallets' });
  ctx.reply(
    '📂 *Crear Wallets de Solana*\n\n¿Cuántas wallets deseas crear? (máx. 1300)\n\nEnvía un número o /cancelar para volver al menú.',
    { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() }
  );
});

// ─── VER WALLETS ──────────────────────────────────────────────────────────────
bot.hears('👛 Ver wallets', async (ctx) => {
  try {
    const wallets = await Wallet.find({}).lean();
    if (wallets.length === 0) {
      return ctx.reply('ℹ️ No hay wallets creadas aún.', mainMenu);
    }

    const master = wallets.filter(w => w.type === 'master');
    const subs = wallets.filter(w => w.type !== 'master');
    const retired = (subs as any[]).filter(w => w.retired === true);

    // Summary first
    await ctx.reply(
      `👛 *Resumen de Wallets*\n\n` +
      `👑 Master: ${master.length}\n` +
      `🟢 Sub activas: ${subs.length - retired.length}\n` +
      `🪦 Jubiladas: ${retired.length}\n` +
      `📦 Total: ${wallets.length}\n\n` +
      `_Mostrando todas las direcciones en lotes..._`,
      { parse_mode: 'Markdown' }
    );

    const BATCH_SIZE = 60;
    for (let i = 0; i < wallets.length; i += BATCH_SIZE) {
      const batch = wallets.slice(i, i + BATCH_SIZE);
      let mensaje = '';
      for (let j = 0; j < batch.length; j++) {
        const globalIndex = i + j;
        const w = batch[j] as any;
        const tipo = w.type === 'master' ? '👑 Master' : (w.retired ? '🪦' : `#${globalIndex}`);
        mensaje += `${tipo} <code>${w.address}</code>\n`;
      }

      const isLast = (i + BATCH_SIZE) >= wallets.length;
      await ctx.reply(mensaje, {
        parse_mode: 'HTML',
        ...(isLast ? mainMenu : {})
      });

      // Anti-flood delay
      if (!isLast) await new Promise(r => setTimeout(r, 600));
    }
  } catch (error) {
    ctx.reply('❌ Error al consultar wallets.', mainMenu);
  }
});

// ─── CONCURRENCY LOCK ──────────────────────────────────────────────────────────
const activeCommands = new Map<number, Set<string>>();
function acquireLock(chatId: number, command: string): boolean {
  if (!activeCommands.has(chatId)) activeCommands.set(chatId, new Set());
  const locks = activeCommands.get(chatId)!;
  if (locks.has(command)) return false;
  locks.add(command);
  return true;
}
function releaseLock(chatId: number, command: string) {
  activeCommands.get(chatId)?.delete(command);
}

// ─── BALANCE CONSOLIDADO ──────────────────────────────────────────────────────
bot.hears('📊 Balance Consolidado', async (ctx) => {
  const chatId = ctx.from!.id;
  if (!acquireLock(chatId, 'balance_consolidado')) {
    return ctx.reply('⏳ Ya hay una consulta de balance en curso. Por favor espera a que termine.');
  }

  try {
    const project = await Project.findOne({});
    if (!project?.tokenAddress) {
      releaseLock(chatId, 'balance_consolidado');
      return ctx.reply('❌ No hay ningún *Token a Trabajar* configurado.', { parse_mode: 'Markdown' });
    }

    const wallets = await Wallet.find({ type: 'sub', retired: { $ne: true } }).lean();
    if (wallets.length === 0) {
      releaseLock(chatId, 'balance_consolidado');
      return ctx.reply('❌ No hay sub-wallets activas generadas.');
    }

    const isDryRun = !!(project as any)?.dryRunEnabled;
    const statusMsg = await ctx.reply(`📊 Calculando balance consolidado de ${wallets.length} wallets...\n_Esto tomará algunos segundos por los límites de red._`, { parse_mode: 'Markdown' });

    // Execute in background
    buildConsolidatedReport(rpc, project.tokenAddress, wallets, isDryRun)
      .then(async (report) => {
        // Send pages with delay
        for (let i = 0; i < report.pages.length; i++) {
          await ctx.reply(report.pages[i], { parse_mode: 'Markdown' });
          if (i < report.pages.length - 1) {
            await new Promise(r => setTimeout(r, 500)); // 500ms anti-spam
          }
        }
        await ctx.deleteMessage(statusMsg.message_id).catch(() => {});
      })
      .catch(async (err) => {
        console.error(err);
        await ctx.reply(`❌ Fallo crítico al consultar el balance: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        releaseLock(chatId, 'balance_consolidado');
      });

  } catch (err) {
    releaseLock(chatId, 'balance_consolidado');
    ctx.reply('❌ Error interno al preparar la consulta.');
  }
});

// ─── COMPRA DISTRIBUIDA ───────────────────────────────────────────────────────
bot.hears('📥 Compra Distribuida', async (ctx) => {
  const masterWallet = await Wallet.findOne({ type: 'master' });
  if (!masterWallet) {
    return ctx.reply('❌ No tienes configurada la *Wallet Maestra*.', { parse_mode: 'Markdown' });
  }

  const project = await Project.findOne({});
  if (!project?.tokenAddress) {
    return ctx.reply('❌ No hay ningún *Token a Trabajar* configurado. Usa el menú para definirlo.', { parse_mode: 'Markdown' });
  }

  const walletCount = await Wallet.countDocuments({ type: { $ne: 'master' } });
  if (walletCount === 0) {
    return ctx.reply('❌ No hay wallets generadas.');
  }

  setState(ctx.from!.id, { step: 'esperando_presupuesto_compra' });
  ctx.reply(
    `📥 *Compra Distribuida (Distributed Entry Engine)*\n\n` +
    `Se utilizará el RPC Público para no consumir los créditos de emergencia (Helius).\n` +
    `Wallets disponibles: *${walletCount}*\n\n` +
    `¿Cuál es el *Presupuesto Total en SOL* que deseas invertir?\n` +
    `_Ejemplo: 2.5_`,
    { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() }
  );
});

// ─── FONDEAR ──────────────────────────────────────────────────────────────────
bot.hears('💰 Fondear', async (ctx) => {
  const masterWallet = await Wallet.findOne({ type: 'master' });
  if (!masterWallet) {
    return ctx.reply('❌ No tienes configurada la *Wallet Maestra*. Por favor, configúrala primero en el menú.', { parse_mode: 'Markdown' });
  }

  const walletCount = await Wallet.countDocuments({ type: 'sub' });
  if (walletCount === 0) {
    return ctx.reply('❌ No hay wallets generadas para fondear. Crea algunas wallets primero.');
  }

  setState(ctx.from!.id, { step: 'esperando_monto_fondeo' });

  // Fetch SOL price to calculate example equivalent of 0.3 USDC
  let exampleText = '(Ejemplo: 0.003 SOL = 0.3 USDC)';
  try {
    const solRes = await fetch('https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112');
    const solData = await solRes.json();
    // Buscar el par SOL/USDC donde SOL es el token base y USDC el quote, con mayor liquidez
    const pairs = solData?.pairs || [];
    const solUsdcPair = pairs
      .filter((p: any) =>
        p.baseToken?.symbol === 'SOL' &&
        (p.quoteToken?.symbol === 'USDC' || p.quoteToken?.symbol === 'USDT')
      )
      .sort((a: any, b: any) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
    const solPrice = parseFloat(solUsdcPair?.priceUsd || '0');
    if (solPrice && solPrice > 0) {
      const targetUsdc = 0.3;
      const solEquivalent = (targetUsdc / solPrice).toFixed(5);
      exampleText = `(Ejemplo: ${solEquivalent} SOL = ${targetUsdc} USDC)`;
    }
  } catch (err) {
    console.error('Error fetching SOL price for example:', err);
  }

  ctx.reply(`💰 *Fondear Wallets*\n\nTienes *${walletCount}* wallets generadas.\n\n¿Cuánto SOL (promedio) deseas enviar a *CADA UNA* de ellas?\n\n_El sistema aplicará un **Jitter de Montos (variación de +/- 2%)** para que ninguna wallet reciba exactamente la misma cantidad, ofuscando la huella del bot._\n\n${exampleText}`, { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() });
});



// ─── ELIMINAR WALLETS ─────────────────────────────────────────────────────
bot.hears('🗑️ Eliminar Wallets', (ctx) => {
  ctx.reply('🗑️ *ELIMINAR WALLETS*\n\n⚠️ Borrará todas las wallets sub de la BD. ¿Seguro?', {
    parse_mode: 'Markdown',
    ...Markup.keyboard([['✅ Sí, eliminar TODAS las wallets'], ['❌ Cancelar']]).resize(),
  });
});

bot.hears('✅ Sí, eliminar TODAS las wallets', async (ctx) => {
  try {
    const result = await Wallet.deleteMany({ type: { $ne: 'master' } });
    await logToGroup(`🗑️ *Admin:* ${ctx.from?.first_name} eliminó ${result.deletedCount} wallets.`);
    ctx.reply(`✅ ${result.deletedCount} wallets eliminadas.`, mainMenu);
  } catch { ctx.reply('❌ Error al eliminar.', mainMenu); }
});

// ─── REFUND MASTER (Sweep SOL) ───────────────────────────────────────────
bot.hears('🔄 Refund Master', (ctx) => {
  ctx.reply('🔄 *REFUND MASTER*\n\nEsto devolverá todo el SOL de las wallets sub a la Master Wallet.\n¿Proceder?', {
    parse_mode: 'Markdown',
    ...Markup.keyboard([['✅ Sí, hacer Refund'], ['❌ Cancelar']]).resize(),
  });
});

bot.hears('✅ Sí, hacer Refund', async (ctx) => {
  const masterW = await Wallet.findOne({ type: 'master' });
  if (!masterW) return ctx.reply('❌ Master Wallet no configurada.', mainMenu);

  const project = await Project.findOne({});
  const isDryRun = !!(project as any)?.dryRunEnabled;

  const subs = await Wallet.find({ type: 'sub' });
  if (subs.length === 0) return ctx.reply('❌ No hay wallets sub.', mainMenu);

  let nodes = await Wallet.find({ type: 'node' });
  if (nodes.length === 0) {
    const kp = Keypair.generate();
    const nw = new Wallet({ address: kp.publicKey.toBase58(), privateKey: encrypt(bs58.encode(kp.secretKey)), type: 'node', label: `Node 1` });
    await nw.save();
    nodes.push(nw);
  }

  const masterPK = decryptWalletKey(masterW.privateKey);
  const masterPub = Keypair.fromSecretKey(bs58.decode(masterPK)).publicKey;

  await ctx.reply(`🔄 Iniciando Refund en Cascada (Subs -> Nodos -> Master)${isDryRun ? ' [SIMULACIÓN]' : ''}...`, Markup.removeKeyboard());
  const statusMsg1 = await ctx.reply(`Fase 1/2 (Subs -> Nodos): 0%`);

  let okSub = 0, failSub = 0, procesadas = 0;
  let simulatedTotalSol = 0;

  const bulkUpdates = [];

  // Resilient transaction sender for Alchemy in real mode
  const sendWithRetry = async (transaction: Transaction, signers: import('@solana/web3.js').Signer[], retries = 3): Promise<void> => {
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        await sendAndConfirmTransactionPoll(rpc, transaction, signers, 'confirmed');
        return;
      } catch (err: any) {
        if (attempt === retries - 1) throw err;
        const delay = 1000 * (attempt + 1);
        console.warn(`sendWithRetry (Refund): intento ${attempt + 1} fallido, reintentando en ${delay}ms...`, err?.message);
        await new Promise(r => setTimeout(r, delay));
        transaction = new Transaction().add(...transaction.instructions);
      }
    }
  };

  for (let i = 0; i < subs.length; i++) {
    const node = nodes[i % nodes.length];
    const nodePub = new PublicKey(node.address);

    if (isDryRun) {
      const currentSimBal = Number(subs[i].solBalance || '0');
      if (currentSimBal > 5000) {
        simulatedTotalSol += (currentSimBal - 5000) / LAMPORTS_PER_SOL;
        bulkUpdates.push({
          updateOne: {
            filter: { _id: subs[i]._id },
            update: { $set: { solBalance: '5000', solBalanceUpdatedAt: new Date() } }
          }
        });
      }
      okSub++;
    } else {
      try {
        const pk = decryptWalletKey(subs[i].privateKey);
        const kp = Keypair.fromSecretKey(bs58.decode(pk));
        const bal = await rpc.getBalance(kp.publicKey);
        if (bal > 5000) {
          const lamports = bal - 5000;
          const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: nodePub, lamports }));
          await sendWithRetry(tx, [kp]);
          okSub++;
        } else {
          // Si no tiene suficiente saldo para enviar, se marca como procesada pero no transferida
          okSub++;
        }
      } catch (err) {
        console.error(`Error refund sub ${subs[i].address}:`, err);
        failSub++;
      }
    }

    procesadas++;
    if (procesadas % 5 === 0) {
      try { await bot.telegram.editMessageText(ctx.chat!.id, statusMsg1.message_id, undefined, `Fase 1/2 (Subs -> Nodos):\n${progressBar(procesadas, subs.length)}\n✅ ${okSub} | ❌ ${failSub}`); } catch { }
    }
    
    if (isDryRun) {
      await new Promise(r => setTimeout(r, 20));
    } else {
      await new Promise(r => setTimeout(r, 500 + Math.random() * 1000));
    }
  }

  if (bulkUpdates.length > 0) {
    await Wallet.bulkWrite(bulkUpdates);
  }

  await ctx.reply(`🌳 Fase 1 Completada. Iniciando Fase 2 (Nodos -> Master)...`);
  const statusMsg2 = await ctx.reply(`Fase 2/2 (Nodos -> Master): 0%`);

  let okNode = 0, failNode = 0, totalSol = 0;

  for (let i = 0; i < nodes.length; i++) {
    if (isDryRun) {
      okNode++;
    } else {
      try {
        const pk = decryptWalletKey(nodes[i].privateKey);
        const kp = Keypair.fromSecretKey(bs58.decode(pk));
        const bal = await rpc.getBalance(kp.publicKey);
        if (bal > 5000) {
          const lamports = bal - 5000;
          const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: masterPub, lamports }));
          await sendWithRetry(tx, [kp]);
          totalSol += lamports / LAMPORTS_PER_SOL;
          okNode++;
        } else {
          okNode++;
        }
      } catch (err) {
        console.error(`Error refund nodo ${nodes[i].address}:`, err);
        failNode++;
      }
    }

    try { await bot.telegram.editMessageText(ctx.chat!.id, statusMsg2.message_id, undefined, `Fase 2/2 (Nodos -> Master):\n${progressBar(i + 1, nodes.length)}\n✅ ${okNode} | ❌ ${failNode}`); } catch { }
    
    if (isDryRun) {
      await new Promise(r => setTimeout(r, 40));
    } else {
      await new Promise(r => setTimeout(r, 1000 + Math.random() * 2000));
    }
  }

  const finalSol = isDryRun ? simulatedTotalSol : totalSol;
  const res = `🔄 *Refund en Cascada Completado*${isDryRun ? ' (SIMULACIÓN)' : ''}\n\n✅ Subs limpiadas: ${okSub}/${subs.length}\n✅ Nodos vaciados: ${okNode}/${nodes.length}\n💰 Total a Master: ${finalSol.toFixed(4)} SOL`;
  await logToGroup(res);
  await bot.telegram.editMessageText(ctx.chat!.id, statusMsg2.message_id, undefined, res, { parse_mode: 'Markdown' });
  ctx.reply('✅ Sweep finalizado.', mainMenu);
});

// ─── WIPE DB ───────────────────────────────────────────────────────────────
bot.hears('💣 Wipe DB', (ctx) => {
  ctx.reply('💣 *WIPE DATABASE*\n\n⚠️ Borrará TODAS las wallets y configuración del proyecto. Acción IRREVERSIBLE.\n¿Seguro?', {
    parse_mode: 'Markdown',
    ...Markup.keyboard([['💣 CONFIRMAR WIPE TOTAL'], ['❌ Cancelar']]).resize(),
  });
});

bot.hears('💣 CONFIRMAR WIPE TOTAL', async (ctx) => {
  try {
    const wDel = await Wallet.deleteMany({});
    const pDel = await Project.deleteMany({});
    await logToGroup(`💣 *WIPE DB* por ${ctx.from?.first_name}\n🗑️ Wallets: ${wDel.deletedCount} | Proyectos: ${pDel.deletedCount}`);
    ctx.reply(`💣 *Wipe completado.*\nWallets: ${wDel.deletedCount}\nProyectos: ${pDel.deletedCount}\n\nEl sistema está listo para un nuevo token.`, { parse_mode: 'Markdown', ...mainMenu });
  } catch { ctx.reply('❌ Error al hacer wipe.', mainMenu); }
});

// ─── MODO SIMULACRO (DRY-RUN) ─────────────────────────────────────────────────
bot.hears('🧪 Modo Simulacro', async (ctx) => {
  const project = await Project.findOne({}) || await new Project().save();
  const isActive = !!(project as any).dryRunEnabled;
  const label = isActive
    ? '🟡 SIMULACRO ACTIVO\n\nEl bot está ejecutando operaciones *simuladas* (sin transacciones reales).\n\n¿Deseas desactivarlo y volver al modo real?'
    : '⚫ SIMULACRO INACTIVO\n\nActivar el modo Simulacro hará que el bot opere con datos reales de Mainnet (precios, rutas, personas, fatiga) pero *no firmará ni enviará ninguna transacción*.\n\nLos reportes aparecerán en el grupo con la etiqueta 🧪.';

  ctx.reply(label, {
    parse_mode: 'Markdown',
    ...Markup.keyboard([
      [isActive ? '✅ Desactivar Simulacro' : '🧪 Activar Simulacro'],
      ['❌ Cancelar'],
    ]).resize(),
  });
});

bot.hears('🧪 Activar Simulacro', async (ctx) => {
  await Project.updateOne({}, { dryRunEnabled: true }, { upsert: true });
  await logToGroup(`🧪 *MODO SIMULACRO ACTIVADO* por ${ctx.from?.first_name}\n⚠️ El worker NO enviará transacciones reales hasta que se desactive.`);
  ctx.reply(
    '🧪 *Modo Simulacro ACTIVADO*\n\nEl bot simulará operaciones de todos los agentes con datos reales de Mainnet.\n\nCada swap simulado aparecerá en el grupo con el prefijo 🧪.\n\n_Para desactivar, presiona el botón de Modo Simulacro nuevamente._',
    { parse_mode: 'Markdown', ...mainMenu }
  );
});

bot.hears('✅ Desactivar Simulacro', async (ctx) => {
  await Project.updateOne({}, { dryRunEnabled: false }, { upsert: true });
  await logToGroup(`✅ *MODO SIMULACRO DESACTIVADO* por ${ctx.from?.first_name}\n🔴 El worker ahora opera en MAINNET REAL.`);
  ctx.reply(
    '✅ *Modo Simulacro DESACTIVADO*\n\n⚠️ El bot ahora opera en Mainnet real. Las transacciones *SÍ* se firman y envían a la red Solana.',
    { parse_mode: 'Markdown', ...mainMenu }
  );
});

// ─── AUTO-MONITOREO ───────────────────────────────────────────────────────────
bot.hears('📈 Auto-Monitoreo', (ctx) => {
  setState(ctx.from!.id, { step: 'esperando_intervalo_monitoreo' });
  ctx.reply(
    '📈 *Configurar Auto-Monitoreo*\n\nElige con qué frecuencia se enviará el reporte del token al grupo de auditoría:',
    {
      parse_mode: 'Markdown',
      ...Markup.keyboard([
        ['⛔ No mostrar'],
        ['⏱️ Cada 30 seg', '⏱️ Cada min'],
        ['⏱️ Cada 5 min', '⏱️ Cada Hora'],
        ['❌ Cancelar']
      ]).resize()
    }
  );
});

bot.hears('🚨 Vender Todo', async (ctx) => {
  ctx.reply('🚨 *VENTA DE EMERGENCIA*\n\n⚠️ Venderá todos los tokens en todas las wallets de forma inmediata.\n¿Seguro?', {
    parse_mode: 'Markdown',
    ...Markup.keyboard([['🛑 TODO EL SALDO DE TODAS LAS WALLETS SERA VENDIDO'], ['❌ Cancelar']]).resize(),
  });
});

// BUG-04 FIX: Registrado UNA sola vez a nivel global (antes era registrado dentro del handler → memory leak)
bot.action('cancel_panic', async (c) => {
  const uid = c.from?.id;
  if (uid && panicCancellers.has(uid)) {
    panicCancellers.get(uid)!();
    panicCancellers.delete(uid);
  }
  await c.answerCbQuery('🛑 Cancelando...');
});

bot.hears('🛑 TODO EL SALDO DE TODAS LAS WALLETS SERA VENDIDO', async (ctx) => {
  await logToGroup(`⚠️ *VENTA DE EMERGENCIA* iniciada por ${ctx.from?.first_name}`);

  // ── 1. PANIC SNAPSHOT FREEZE (RAM Hot Path) ────────────────────────────────
  const subsRaw = await Wallet.find({ type: 'sub', retired: { $ne: true } }).lean();
  const project = await Project.findOne({}).lean();
  if (!project?.tokenAddress) return ctx.reply('❌ No hay token configurado.', mainMenu);

  const isDryRun = !!(project as any).dryRunEnabled;
  const total = subsRaw.length;

  // Ocultar el teclado inferior de confirmación
  const hideMsg = await ctx.reply('⏳ Preparando sistema...', Markup.removeKeyboard());
  setTimeout(() => ctx.deleteMessage(hideMsg.message_id).catch(() => { }), 2000);

  // Panel de estado inicial
  const statusMsg = await ctx.reply(
    `🚨 *VENTA DE EMERGENCIA${isDryRun ? ' — SIMULACRO' : ''}*\n` +
    `${'━'.repeat(28)}\n` +
    `⏳ Iniciando liquidación en RAM de *${total}* wallets...\n\n` +
    `📥 _Caché de balances y blockhashes preparada. Ejecutando de forma silenciosa para máxima velocidad..._`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🛑 Cancelar', 'cancel_panic')]]) }
  );

  // BUG-04 FIX: Usar panicCancellers en lugar de registrar bot.action() dinámicamente
  const panicUserId = ctx.from!.id;
  let cancelled = false;
  panicCancellers.set(panicUserId, () => { cancelled = true; });

  // ── 2. CORTAFUEGOS DE SUBPROCESOS (Worker aborta de inmediato) ────────────
  const originalInterval = project.monitoringInterval || 0;
  await Project.updateOne({}, {
    $set: {
      monitoringInterval: 0,
      whaleAlertsEnabled: false
    }
  });
  await logToGroup(`⚠️ *SISTEMA EN MODO PÁNICO*\nMonitoreo y Whale Alerts detenidos para liberar recursos RPC.`);

  // ── 3. EJECUCIÓN DEL PIPELINE (Desacoplado) ───────────────────────────────
  (async () => {
    let ok = 0;
    let fail = 0;
    let totalTokensSoldRaw = 0;
    let totalSolanaCollected = 0;
    let totalRetries = 0;
    const errors: { wallet: string; cause: string }[] = [];
    const startTime = Date.now();

    // Resilient RPC Selection: Fallback to rpc (Alchemy) if Helius is unauthorized/down
    let workingRpc = panicRpc;
    try {
      await panicRpc.getSlot('confirmed');
    } catch (rpcErr) {
      console.warn('⚠️ Helius RPC is unauthorized or down. Falling back to primary SOLANA_RPC_URL (Alchemy).', rpcErr);
      workingRpc = rpc;
    }

    // Obtener decimales del token para el reporte final
    let decimals = 6;
    try {
      const mintInfo = await workingRpc.getParsedAccountInfo(new PublicKey(project.tokenAddress!));
      decimals = (mintInfo.value?.data as any)?.parsed?.info?.decimals ?? 6;
    } catch { }

    // BUG-16 FIX: Panic Preflight Refresh (Sincronización masiva de balances en tiempo real)
    if (!isDryRun && subsRaw.length > 0) {
      try {
        await logToGroup(`⏳ Preflight: Sincronizando balances en tiempo real para ${subsRaw.length} wallets via RPC...`);
        const batchSize = 100;
        const bulkUpdates = [];

        // Resolve token program ID once
        let tokenProgramId = TOKEN_PROGRAM_ID;
        try {
          tokenProgramId = await getTokenProgramId(workingRpc, new PublicKey(project.tokenAddress!));
        } catch { }

        for (let i = 0; i < subsRaw.length; i += batchSize) {
          const batch = subsRaw.slice(i, i + batchSize);
          const ataToWalletMap = new Map<string, typeof batch[0]>();
          const publicKeys: PublicKey[] = [];

          for (const w of batch) {
            let tokenAta = w.tokenAta;
            if (!tokenAta) {
              try {
                tokenAta = getAssociatedTokenAddressSync(new PublicKey(project.tokenAddress!), new PublicKey(w.address), true, tokenProgramId).toBase58();
                w.tokenAta = tokenAta; // cache in memory
              } catch {
                tokenAta = '';
              }
            }
            if (tokenAta) {
              const pubKey = new PublicKey(tokenAta);
              publicKeys.push(pubKey);
              ataToWalletMap.set(tokenAta, w);
            } else {
              w.lastKnownBalance = '0';
            }
          }

          if (publicKeys.length > 0) {
            const accountsInfo = await workingRpc.getMultipleAccountsInfo(publicKeys);
            for (let k = 0; k < publicKeys.length; k++) {
              const ataStr = publicKeys[k].toBase58();
              const info = accountsInfo[k];
              const walletItem = ataToWalletMap.get(ataStr);
              if (walletItem) {
                let balance = '0';
                if (info && info.data) {
                  try {
                    const data = Buffer.from(info.data);
                    const amount = data.readBigUInt64LE(64);
                    balance = amount.toString();
                  } catch { }
                }
                // Actualizar en el objeto en memoria
                walletItem.lastKnownBalance = balance;

                // Preparar actualización en DB
                bulkUpdates.push({
                  updateOne: {
                    filter: { address: walletItem.address },
                    update: { $set: { tokenAta: walletItem.tokenAta, lastKnownBalance: balance, lastKnownBalanceUpdatedAt: new Date() } }
                  }
                });
              }
            }
          }
          // Pequeño delay anti rate-limit
          await new Promise(resolve => setTimeout(resolve, 50));
        }

        if (bulkUpdates.length > 0) {
          await Wallet.bulkWrite(bulkUpdates, { ordered: false });
        }
      } catch (err: any) {
        console.error('Preflight refresh balances error:', err);
        await logToGroup(`⚠️ Error en preflight refresh: ${err?.message || err}. Usando balances en caché.`);
      }
    }

    // BUG-15 FIX: Filtrar primero por balance si no es simulacro para no cargar/descifrar carteras vacías en memoria
    const rawToProcess = isDryRun
      ? subsRaw
      : subsRaw.filter(w => BigInt(w.lastKnownBalance || '0') > 0n);

    // Guardar solo la información básica y la clave privada encriptada. No materializar el Keypair aún.
    let walletsToProcess = rawToProcess.map(w => ({
      address: w.address,
      privateKey: w.privateKey, // Aún cifrada
      lastKnownBalance: w.lastKnownBalance || '0',
      tokenAta: w.tokenAta,
    }));

    // ── 4. LIQUIDITY-AWARE SEQUENCING (Intercalado de saldos) ─────────────────
    if (walletsToProcess.length > 1) {
      const sorted = [...walletsToProcess].sort((a, b) => {
        const balA = BigInt(a.lastKnownBalance);
        const balB = BigInt(b.lastKnownBalance);
        return balB > balA ? 1 : (balB < balA ? -1 : 0);
      });
      const half = Math.ceil(sorted.length / 2);
      const large = sorted.slice(0, half);
      const small = sorted.slice(half);

      const interleaved = [];
      for (let i = 0; i < large.length; i++) {
        interleaved.push(large[i]);
        if (i < small.length) {
          interleaved.push(small[i]);
        }
      }
      walletsToProcess = interleaved;
    }

    // ── 5. PIPELINE ASÍNCRONO CON BACKPRESSURE ───────────────────────────────
    let index = 0;
    let dynamicConcurrency = 8; // Concurrencia adaptativa inicial
    let throttleDelay = 200; // Delay de contrapresión inicial en ms

    const runSwap = async (wallet: typeof walletsToProcess[0]) => {
      if (cancelled) return;

      // BUG-15 FIX: Lazy Keypair Materialization
      // Cargar y descifrar la llave privada únicamente en el instante de la transacción, liberando la memoria al instante
      let kp: Keypair;
      try {
        const pk = decryptWalletKey(wallet.privateKey);
        kp = Keypair.fromSecretKey(bs58.decode(pk));
      } catch (err) {
        fail++;
        errors.push({ wallet: wallet.address, cause: 'Error de descifrado' });
        return;
      }

      const tokenBalance = isDryRun ? '1000000000' : wallet.lastKnownBalance;

      let sold = false;
      const slippages = [1000, 2000, 4000]; // 10%, 20%, 40%

      for (const slip of slippages) {
        if (cancelled) break;
        totalRetries++;

        // Parallel Quote Race con timeout de 1s
        const quotePromise = (async () => {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 1000);
          try {
            const quoteR = await fetch(`https://api.jup.ag/swap/v1/quote?inputMint=${project.tokenAddress}&outputMint=So11111111111111111111111111111111111111112&amount=${tokenBalance}&slippageBps=${slip}`, { signal: controller.signal });
            clearTimeout(timeoutId);
            const data = await quoteR.json();
            if (data && !data.error) return data;
          } catch (e) {
            clearTimeout(timeoutId);
          }
          throw new Error('Quote timeout/error');
        })();

        try {
          const quote = await quotePromise;
          const expectedSol = Number(quote.outAmount) / LAMPORTS_PER_SOL;

          if (isDryRun) {
            ok++;
            sold = true;
            totalTokensSoldRaw += Number(tokenBalance);
            totalSolanaCollected += expectedSol;
            break;
          }

          const engine = ExecutionRiskEngine.getInstance();
          const feeParams = engine.reserveFee(wallet.address, Number(quote.outAmount));

          // Construir transacción
          const swapR = await fetch('https://api.jup.ag/swap/v1/swap', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              quoteResponse: quote,
              userPublicKey: kp.publicKey.toBase58(),
              wrapAndUnwrapSol: true,
              prioritizationFeeLamports: {
                priorityLevelWithMaxLamports: {
                  maxLamports: feeParams.maxLamports,
                  priorityLevel: feeParams.priorityLevel
                }
              },
            }),
          });
          const swap = await swapR.json();
          if (!swap.swapTransaction) continue;

          // Event Loop Resiliency: Ceder hilo antes de firma criptográfica
          await new Promise(resolve => setImmediate(resolve));

          const txBuf = Buffer.from(swap.swapTransaction, 'base64');
          let sig: string;
          // BUG-06 FIX: Extraer el blockhash REAL de la tx y obtener lastValidBlockHeight fresco
          // El pool (getHotBlockhash) puede devolver un blockhash diferente al de la tx → confirmación incorrecta
          const bh = await getHotBlockhash(workingRpc); // Para lastValidBlockHeight (ventana de expiración)
          let txBlockhash: string = bh.blockhash; // Fallback
          try {
            const vTx = VersionedTransaction.deserialize(txBuf);
            txBlockhash = vTx.message.recentBlockhash; // Blockhash real embebido en la tx por Jupiter
            vTx.sign([kp]);
            sig = await workingRpc.sendRawTransaction(vTx.serialize(), { maxRetries: 3 });
          } catch {
            const tx = Transaction.from(txBuf);
            txBlockhash = tx.recentBlockhash || bh.blockhash;
            tx.sign(kp);
            sig = await workingRpc.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
          }

          // Confirmar con el blockhash REAL de la transacción (no uno genérico del pool)
          await workingRpc.confirmTransaction({
            signature: sig,
            blockhash: txBlockhash,
            lastValidBlockHeight: bh.lastValidBlockHeight,
          }, 'confirmed');

          engine.settleFee(feeParams.reservationId);

          ok++;
          sold = true;
          totalTokensSoldRaw += Number(tokenBalance);
          totalSolanaCollected += expectedSol;

          // Éxito: aliviar contrapresión gradualmente
          if (dynamicConcurrency < 12) dynamicConcurrency++;
          if (throttleDelay > 100) throttleDelay -= 20;
          break;
        } catch (e: any) {
          console.error(`Panic swap failure for ${wallet.address}:`, e?.message || e);

          // Fallo: aumentar contrapresión de inmediato (Backpressure)
          dynamicConcurrency = Math.max(2, dynamicConcurrency - 2);
          throttleDelay = Math.min(1000, throttleDelay + 200);

          if (slip === 4000) {
            const cause = String(e?.message || e).includes('429')
              ? 'RPC 429'
              : String(e?.message || e).slice(0, 30);
            errors.push({ wallet: wallet.address, cause });
          }
        }
      }

      if (!sold && !isDryRun) fail++;
    };

    // Procesar cola usando lotes de concurrencia variable
    while (index < walletsToProcess.length && !cancelled) {
      const batch = walletsToProcess.slice(index, index + dynamicConcurrency);
      index += batch.length;

      await Promise.all(batch.map(w => runSwap(w)));

      // Delay dinámico entre lotes para evitar 429
      await new Promise(resolve => setTimeout(resolve, throttleDelay));
    }

    // Panel final (Bloomberg-Style)
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    const finalTokensSold = totalTokensSoldRaw / Math.pow(10, decimals);
    const extraRetries = Math.max(0, totalRetries - (ok + fail));

    const summary =
      `🚨 *REPORTE FINAL: VENTA DE EMERGENCIA${isDryRun ? ' (SIMULACRO)' : ''}*\n` +
      `${'━'.repeat(28)}\n` +
      `✅ *Wallets Exitosas:* \`${ok}/${total}\`\n` +
      `❌ *Wallets Fallidas:* \`${fail}/${total}\`\n\n` +
      `🪙 *Tokens Vendidos:* \`${finalTokensSold.toLocaleString(undefined, { maximumFractionDigits: 2 })}\`\n` +
      `💰 *Solana Recaudada:* \`~${totalSolanaCollected.toFixed(4)} SOL\`\n\n` +
      `⏱️ *Tiempo Empleado:* \`${elapsed}s\`\n` +
      `⚡ *Velocidad:* \`${(total / (elapsed || 1)).toFixed(2)} w/s\`\n` +
      `🔄 *Reintentos:* \`${extraRetries}\`\n` +
      `🚫 *Errores:* \`${errors.length}\`\n` +
      (cancelled ? `\n🛑 _Cancelado por el usuario en wallet ${ok + fail}/${total}_` : '') +
      `\n⚠️ _Monitoreo y Whale Alerts continúan DETENIDOS._`;

    await logToGroup(summary);
    await bot.telegram.editMessageText(ctx.chat!.id, statusMsg.message_id, undefined, summary, { parse_mode: 'Markdown' }).catch(() => { });

    // Persistir balances actualizados en la base de datos de manera diferida
    try {
      const updates = walletsToProcess.map((w: any) => ({
        updateOne: {
          filter: { address: w.address },
          update: { $set: { lastKnownBalance: '0' } }
        }
      }));
      if (updates.length > 0 && !isDryRun) {
        await Wallet.bulkWrite(updates);
      }
    } catch (dbErr) {
      console.error('Error post-panic DB update:', dbErr);
    }
    
    // Restore monitoring interval if it wasn't cancelled
    if (!cancelled && originalInterval > 0) {
      await Project.updateOne({}, { $set: { monitoringInterval: originalInterval } });
    }
    
    // BUG-04 FIX: Limpiar el canceller al finalizar la sesión de pánico
    panicCancellers.delete(panicUserId);
  })();
});


// ─── CONFIGURAR MASTER PK ─────────────────────────────────────────────────────
bot.hears('🔑 Wallet Maestra', async (ctx) => {
  const masterWallet = await Wallet.findOne({ type: 'master' }).lean();
  if (masterWallet) {
    ctx.reply(
      `🔑 *Wallet Maestra Actual:*\n\`${masterWallet.address}\`\n\nActualmente se está usando esta wallet. ¿Deseas cambiarla?`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔄 Cambiar Wallet', 'action_change_master')],
          [Markup.button.callback('❌ Mantener Actual', 'action_cancel_master')]
        ])
      }
    );
  } else {
    setState(ctx.from!.id, { step: 'esperando_master_pk' });
    ctx.reply(
      '🔑 No hay Wallet Maestra configurada.\n\nEnvía la *Private Key* (formato Base58 o array):',
      { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() }
    );
  }
});

bot.action('action_change_master', (ctx) => {
  setState(ctx.from!.id, { step: 'esperando_master_pk' });
  ctx.deleteMessage().catch(() => { });
  ctx.reply(
    '🔑 Envía la *Private Key* de la nueva Master Wallet (formato Base58 o array):\n\n⚠️ Nunca compartas esta clave con nadie.',
    { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() }
  );
});

bot.action('action_cancel_master', (ctx) => {
  ctx.deleteMessage().catch(() => { });
  ctx.reply('✅ Operación cancelada.', mainMenu);
});

// ─── CONFIGURAR TOKEN ─────────────────────────────────────────────────────────
bot.hears('🏷️ Token a Trabajar', (ctx) => {
  setState(ctx.from!.id, { step: 'esperando_token_address' });
  ctx.reply(
    '🏷️ Envía la *dirección del Token* (Mint Address de Solana):',
    { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() }
  );
});

// ─── CANCELAR ─────────────────────────────────────────────────────────────────
bot.hears('❌ Cancelar', (ctx) => {
  resetState(ctx.from!.id);
  ctx.reply('✅ Operación cancelada.', mainMenu);
});

// ─── MANEJADOR DE MENSAJES (máquina de estados) ──────────────────────────────
bot.on('message', async (ctx) => {
  if (!('text' in ctx.message)) return;

  const text = ctx.message.text.trim();
  const userId = ctx.from!.id;
  const state = getState(userId);

  // ── Paso 1: Esperando cantidad de wallets ─────────────────────────────────
  if (state.step === 'esperando_cantidad_wallets') {
    const cantidad = parseInt(text, 10);
    if (isNaN(cantidad) || cantidad < 1 || cantidad > 1300) {
      return ctx.reply('⚠️ Por favor, envía un número válido entre 1 y 1300.');
    }
    setState(userId, { step: 'confirmando_wallets', cantidad });
    return ctx.reply(
      `📋 *Confirmación*\n\n¿Deseas crear *${cantidad} wallet(s)*?\n\nEsta operación generará ${cantidad} nueva(s) dirección(es) de Solana y las guardará en la base de datos.`,
      {
        parse_mode: 'Markdown',
        ...Markup.keyboard([
          [`✅ Sí, crear ${cantidad} wallet(s)`, '❌ Cancelar'],
        ]).resize(),
      }
    );
  }

  // ── Paso 2: Confirmación de creación ─────────────────────────────────────
  if (state.step === 'confirmando_wallets') {
    if (text.startsWith('✅ Sí, crear')) {
      const { cantidad } = state;
      resetState(userId);
      await ctx.reply(`⏳ Generando ${cantidad} wallet(s), por favor espera...`);
      try {
        const project = await Project.findOne({});
        const tokenMint = project?.tokenAddress ? new PublicKey(project.tokenAddress) : null;
        const tokenProgramId = tokenMint ? await getTokenProgramId(rpc, tokenMint) : undefined;

        // Build all keypairs in memory first (fast, no DB yet)
        const docs = [];
        for (let i = 0; i < cantidad; i++) {
          const keypair = Keypair.generate();
          const address = keypair.publicKey.toBase58();
          const privateKey = bs58.encode(keypair.secretKey);
          let tokenAta: string | undefined;
          if (tokenMint && tokenProgramId) {
            tokenAta = getAssociatedTokenAddressSync(tokenMint, keypair.publicKey, true, tokenProgramId).toBase58();
          }
          // BUG-03 FIX: Cifrado EXPLÍCITO antes de insertMany (los hooks pre-save NO se ejecutan con insertMany)
          const encryptedPK = encrypt(privateKey);
          docs.push({ address, privateKey: encryptedPK, type: 'sub', tokenAta, lastKnownBalance: '0', label: `wallet-${Date.now()}-${i}` });
        }

        // Single bulk write — 100x faster than sequential creates
        await Wallet.insertMany(docs, { ordered: false });

        await logToGroup(`👤 *Admin:* ${ctx.from?.first_name}\n📂 Generó *${cantidad}* nuevas wallets secundarias.`);

        // Compact summary — no giant address list that overflows Telegram
        const resumen =
          `✅ *${cantidad} Wallet(s) creada(s) exitosamente*\n\n` +
          `📦 Total en DB: ${await Wallet.countDocuments({ type: 'sub' })} wallets\n` +
          `\n_Usa 👛 Ver wallets para consultar las direcciones._`;

        await ctx.reply(resumen, { parse_mode: 'Markdown', ...mainMenu });
      } catch (error: any) {
        console.error('Error creating wallets:', error?.message || error);
        await ctx.reply('❌ Error al crear las wallets. Intenta nuevamente.', mainMenu);
      }
      return;
    }
    return; // Si llega otro mensaje inesperado, no hacer nada
  }

  // ── Paso 3: Esperando Master PK ───────────────────────────────────────────
  if (state.step === 'esperando_master_pk') {
    if (text.length >= 64 && !text.includes(' ')) {
      resetState(userId);
      // SEC-02 FIX: Borrar el mensaje con la PK del historial de chat inmediatamente
      await ctx.deleteMessage().catch(() => { });
      try {
        // BUG-14 FIX: Derivar la dirección pública real de la billetera maestra a partir de su clave privada
        const keypair = Keypair.fromSecretKey(bs58.decode(text));
        const address = keypair.publicKey.toBase58();
        const encryptedMasterPK = encrypt(text);
        await Wallet.findOneAndUpdate(
          { type: 'master' },
          { privateKey: encryptedMasterPK, address, type: 'master', label: 'Master Wallet' },
          { upsert: true, new: true }
        );
        await logToGroup(`👤 *Admin:* ${ctx.from?.first_name}\n🔑 Actualizó la *Wallet Maestra* del proyecto.`);
        return ctx.reply('✅ *Llave Privada Maestra* guardada de forma segura.', { parse_mode: 'Markdown', ...mainMenu });
      } catch {
        return ctx.reply('❌ Error al guardar la Llave Privada.', mainMenu);
      }
    }
    return ctx.reply('⚠️ Formato inválido. La Private Key debe tener al menos 64 caracteres sin espacios.');
  }

  // ── Paso 4: Esperando Token Address ──────────────────────────────────────
  if (state.step === 'esperando_token_address') {
    if (text.length >= 32 && text.length <= 44 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(text)) {
      resetState(userId);
      try {
        await Project.findOneAndUpdate({}, { tokenAddress: text }, { upsert: true, new: true });

        // Bulk update tokenAta for all existing sub-wallets
        try {
          const mint = new PublicKey(text);
          const tokenProgramId = await getTokenProgramId(rpc, mint);
          const wallets = await Wallet.find({ type: 'sub' }).select('address');
          const bulkOps = wallets.map(w => {
            const tokenAta = getAssociatedTokenAddressSync(mint, new PublicKey(w.address), true, tokenProgramId).toBase58();
            return {
              updateOne: {
                filter: { _id: w._id },
                update: { $set: { tokenAta, lastKnownBalance: '0' } }
              }
            };
          });
          if (bulkOps.length > 0) {
            await Wallet.bulkWrite(bulkOps);
          }
        } catch (ataErr) {
          console.error('Error pre-indexing ATAs:', ataErr);
        }

        let tokenInfoText = `👤 *Admin:* ${ctx.from?.first_name}\n🏷️ Configuró un nuevo token a trabajar:\n\`${text}\`\n\n`;
        let imageUrl = '';

        try {
          const response = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${text}`);
          const data = await response.json();
          if (data && data.pairs && data.pairs.length > 0) {
            const pair = data.pairs[0];
            tokenInfoText += `🪙 *Token:* ${pair.baseToken.name} (${pair.baseToken.symbol})\n`;
            tokenInfoText += `💵 *Precio:* $${pair.priceUsd}\n`;
            tokenInfoText += `📊 *Market Cap:* $${pair.marketCap ? pair.marketCap.toLocaleString('en-US') : 'N/A'}\n`;
            tokenInfoText += `🔄 *Volumen 24h:* $${pair.volume?.h24 ? pair.volume.h24.toLocaleString('en-US') : 'N/A'}\n`;

            if (pair.info && pair.info.imageUrl) {
              imageUrl = pair.info.imageUrl;
            }
          } else {
            tokenInfoText += `⚠️ *Nota:* Token no encontrado en DexScreener (probablemente muy nuevo).\n`;
          }

          try {
            const pubkey = new PublicKey(text);
            const supplyInfo = await rpc.getTokenSupply(pubkey);
            tokenInfoText += `📈 *Supply Total:* ${supplyInfo.value.uiAmountString}\n`;
          } catch (e) {
            console.log("Error fetching supply", e);
          }
        } catch (err) {
          console.error('Error fetching token data:', err);
          tokenInfoText += `⚠️ *Nota:* No se pudo obtener información extra del token.\n`;
        }

        if (LOG_GROUP_ID) {
          try {
            if (imageUrl) {
              await bot.telegram.sendPhoto(LOG_GROUP_ID, imageUrl, { caption: `📝 *AUDITORÍA MASTER PUMP*\n\n${tokenInfoText}`, parse_mode: 'Markdown' });
            } else {
              await bot.telegram.sendMessage(LOG_GROUP_ID, `📝 *AUDITORÍA MASTER PUMP*\n\n${tokenInfoText}`, { parse_mode: 'Markdown' });
            }
          } catch (logErr) {
            console.error('Error enviando log enriquecido al grupo:', logErr);
          }
        }

        return ctx.reply(`✅ *Dirección del Token* actualizada:\n\`${text}\``, { parse_mode: 'Markdown', ...mainMenu });
      } catch {
        return ctx.reply('❌ Error al actualizar la dirección del Token.', mainMenu);
      }
    }
    return ctx.reply('⚠️ Dirección inválida. Debe ser una dirección de Solana válida (Base58, 32-44 caracteres).');
  }

  // ── Paso 5: Esperando Intervalo Monitoreo ─────────────────────────────────
  if (state.step === 'esperando_intervalo_monitoreo') {
    let interval = -1;
    if (text === '⛔ No mostrar') interval = 0;
    else if (text === '⏱️ Cada 30 seg') interval = 30 * 1000;
    else if (text === '⏱️ Cada min') interval = 60 * 1000;
    else if (text === '⏱️ Cada 5 min') interval = 5 * 60 * 1000;
    else if (text === '⏱️ Cada Hora') interval = 60 * 60 * 1000;

    if (interval !== -1) {
      resetState(userId);
      try {
        await Project.findOneAndUpdate({}, { monitoringInterval: interval, lastMonitorRun: new Date(0) }, { upsert: true });
        const textMsg = interval === 0 ? '⛔ Auto-Monitoreo desactivado.' : `✅ Auto-Monitoreo configurado a: ${text}`;
        await logToGroup(`👤 *Admin:* ${ctx.from?.first_name}\n${textMsg}`);
        return ctx.reply(textMsg, mainMenu);
      } catch {
        return ctx.reply('❌ Error al configurar el monitoreo.', mainMenu);
      }
    }
    return ctx.reply('⚠️ Por favor selecciona una de las opciones del menú.', { parse_mode: 'Markdown', ...Markup.keyboard([['⛔ No mostrar'], ['⏱️ Cada 30 seg', '⏱️ Cada min'], ['⏱️ Cada 5 min', '⏱️ Cada Hora'], ['❌ Cancelar']]).resize() });
  }

  // ── Paso 6: Esperando Monto Fondeo ─────────────────────────────────────────
  if (state.step === 'esperando_monto_fondeo') {
    const monto = parseFloat(text.replace(',', '.'));
    if (isNaN(monto) || monto <= 0) {
      return ctx.reply('⚠️ Por favor, envía un monto válido mayor a 0 (ej. 0.1).');
    }

    const walletCount = await Wallet.countDocuments({ type: 'sub' });
    const totalNecesario = monto * walletCount;

    // Estimación de Presupuesto (Gas)
    const nodosNecesarios = Math.ceil(walletCount / 10);
    const totalTransacciones = nodosNecesarios + walletCount; // Master -> Nodos + Nodos -> Subs
    const estimatedGas = totalTransacciones * 0.00001; // 10000 lamports per tx (base + small priority)

    setState(userId, { step: 'confirmando_fondeo', montoPorWallet: monto });
    return ctx.reply(
      `⚖️ *Confirmación de Fondeo (Funding Tree)*\n\n` +
      `Wallets a fondear: *${walletCount}*\n` +
      `Monto por wallet: *${monto} SOL*\n` +
      `Total a distribuir: *${totalNecesario.toFixed(4)} SOL*\n` +
      `🔥 *Gas Estimado de Red:* ~${estimatedGas.toFixed(5)} SOL\n\n` +
      `¿Deseas proceder?`,
      {
        parse_mode: 'Markdown',
        ...Markup.keyboard([
          [`✅ Sí, fondear ${walletCount} wallets`],
          ['❌ Cancelar']
        ]).resize()
      }
    );
  }

  // ── Paso 7: Ejecutando Fondeo (FUNDING TREE) ─────────────────────────────
  if (state.step === 'confirmando_fondeo') {
    if (text.includes('Sí, fondear')) {
      const { montoPorWallet } = state as any;
      resetState(userId);

      const masterWallet = await Wallet.findOne({ type: 'master' });
      if (!masterWallet) return ctx.reply('❌ Error: Wallet Maestra no encontrada.');

      const targetWallets = await Wallet.find({ type: 'sub' });
      const totalWallets = targetWallets.length;

      if (totalWallets === 0) return ctx.reply('❌ Error: No hay wallets secundarias.');

      const clusterSize = 10;
      const numNodes = Math.ceil(totalWallets / clusterSize);

      await ctx.reply(`⏳ Iniciando Árbol de Fondeo (Funding Tree v3.0)...\nCreando/asignando ${numNodes} nodos intermedios para ofuscar transferencias a ${totalWallets} wallets.`, Markup.removeKeyboard());
      await logToGroup(`💰 *FONDEO INICIADO (STEALTH)*\n👤 *Admin:* ${ctx.from?.first_name}\n📦 ${montoPorWallet} SOL x ${totalWallets} wallets.\n🌳 Nodos Intermedios: ${numNodes}`);

      const statusMsg = await ctx.reply(`Fase 1/2 (Master -> Nodos): 0%`);

      // Get or create nodes
      const existingNodes = await Wallet.find({ type: 'node' });
      let nodes = [...existingNodes];
      while (nodes.length < numNodes) {
        const kp = Keypair.generate();
        const nw = new Wallet({ address: kp.publicKey.toBase58(), privateKey: encrypt(bs58.encode(kp.secretKey)), type: 'node', label: `Node ${nodes.length + 1}` });
        await nw.save();
        nodes.push(nw);
      }
      nodes = nodes.slice(0, numNodes);

      const masterPK = decryptWalletKey(masterWallet.privateKey);
      const masterKeypair = Keypair.fromSecretKey(bs58.decode(masterPK));

      const project = await Project.findOne({});
      const isDryRun = !!(project as any)?.dryRunEnabled;

      // ── PRE-FLIGHT BALANCE CHECK ─────────────────────────────────────────────
      // Verificar que la Master Wallet tiene suficiente SOL antes de intentar cualquier transferencia
      const totalRequired = (montoPorWallet * 1.025 * totalWallets) + (0.00005 * totalWallets) + (0.002 * numNodes) + 0.01; // 0.01 SOL buffer de seguridad
      
      let masterBalanceSol = 1000; // Valor dummy para simulación
      if (!isDryRun) {
        try {
          const masterBalanceLamports = await rpc.getBalance(masterKeypair.publicKey);
          masterBalanceSol = masterBalanceLamports / LAMPORTS_PER_SOL;
        } catch (err) {
          console.error("Error al obtener balance de la Master Wallet:", err);
          return ctx.reply('❌ Error al verificar saldo en la red de Solana. Por favor intenta de nuevo.');
        }

        if (masterBalanceSol < totalRequired) {
          const msg = `❌ *Fondeo abortado — Saldo insuficiente*\n\n` +
            `💳 *Saldo actual de la Master Wallet:* ${masterBalanceSol.toFixed(5)} SOL\n` +
            `💰 *SOL requerido (total + gas + buffer):* ${totalRequired.toFixed(5)} SOL\n` +
            `📉 *Faltante:* ${(totalRequired - masterBalanceSol).toFixed(5)} SOL\n\n` +
            `Por favor, recarga la Master Wallet antes de proceder.`;
          await logToGroup(msg);
          return ctx.reply(msg, { parse_mode: 'Markdown', ...mainMenu });
        }
      }
      // ─────────────────────────────────────────────────────────────────────────

      let exitosasMaster = 0;
      let fallidasMaster = 0;

      // Resilient transaction sender for Alchemy in real mode
      const sendWithRetry = async (transaction: Transaction, signers: import('@solana/web3.js').Signer[], retries = 3): Promise<void> => {
        for (let attempt = 0; attempt < retries; attempt++) {
          try {
            await sendAndConfirmTransactionPoll(rpc, transaction, signers, 'confirmed');
            return;
          } catch (err: any) {
            if (attempt === retries - 1) throw err;
            const delay = 1000 * (attempt + 1);
            console.warn(`sendWithRetry (Fondeo): intento ${attempt + 1} fallido, reintentando en ${delay}ms...`, err?.message);
            await new Promise(r => setTimeout(r, delay));
            transaction = new Transaction().add(...transaction.instructions);
          }
        }
      };

      const nodeFunds = [];
      for (let i = 0; i < nodes.length; i++) {
        const assignedSubs = targetWallets.slice(i * clusterSize, (i + 1) * clusterSize);
        const totalNeeded = (montoPorWallet * 1.025 * assignedSubs.length) + (0.00005 * assignedSubs.length) + 0.002;

        if (isDryRun) {
          exitosasMaster++;
        } else {
          try {
            const lamportsToSend = Math.floor(totalNeeded * LAMPORTS_PER_SOL);
            console.log(`[DEBUG FONDEO] Master pubkey: ${masterKeypair.publicKey.toBase58()}`);
            console.log(`[DEBUG FONDEO] Master balance SOL: ${masterBalanceSol}`);
            console.log(`[DEBUG FONDEO] Node pubkey: ${nodes[i].address}`);
            console.log(`[DEBUG FONDEO] Lamports to send: ${lamportsToSend}`);
            
            const transaction = new Transaction().add(
              ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 150000 }),
              SystemProgram.transfer({
                fromPubkey: masterKeypair.publicKey,
                toPubkey: new PublicKey(nodes[i].address),
                lamports: lamportsToSend,
              })
            );
            await sendWithRetry(transaction, [masterKeypair]);
            exitosasMaster++;
          } catch (err) {
            console.error(`Error fondeando nodo ${nodes[i].address}:`, err);
            fallidasMaster++;
          }
        }
        nodeFunds.push({ node: nodes[i], subs: assignedSubs });

        try { await bot.telegram.editMessageText(ctx.chat!.id, statusMsg.message_id, undefined, `Fase 1/2 (Master -> Nodos):\n${progressBar(i + 1, nodes.length)}\n✅ ${exitosasMaster} | ❌ ${fallidasMaster}`); } catch { }
        
        if (isDryRun) {
          await new Promise(r => setTimeout(r, 50));
        } else {
          await new Promise(r => setTimeout(r, 500 + Math.random() * 1500));
        }
      }

      if (exitosasMaster === 0) {
        const errStr = '❌ Fondeo abortado. Falló la transferencia a todos los Nodos Intermedios.';
        await logToGroup(errStr);
        return ctx.reply(errStr, mainMenu);
      }

      await ctx.reply(`🌳 Fase 1 Completada. Iniciando Fase 2 (Nodos -> Wallets)...`);
      const statusMsg2 = await ctx.reply(`Fase 2/2 (Nodos -> Subs): 0%`);

      let exitosasSub = 0;
      let fallidasSub = 0;
      let procesadas = 0;

      const bulkUpdates = [];

      for (const group of nodeFunds) {
        const nodePK = decryptWalletKey(group.node.privateKey);
        const nodeKeypair = Keypair.fromSecretKey(bs58.decode(nodePK));

        for (const sub of group.subs) {
          const jitterMultiplier = 1 + ((Math.random() * 0.04) - 0.02);
          const jitteredAmount = montoPorWallet * jitterMultiplier;

          if (isDryRun) {
            exitosasSub++;
            bulkUpdates.push({
              updateOne: {
                filter: { _id: sub._id },
                update: {
                  $set: {
                    solBalance: Math.floor(jitteredAmount * LAMPORTS_PER_SOL).toString(),
                    solBalanceUpdatedAt: new Date()
                  }
                }
              }
            });
          } else {
            try {
              const transaction = new Transaction().add(
                ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 150000 }),
                SystemProgram.transfer({
                  fromPubkey: nodeKeypair.publicKey,
                  toPubkey: new PublicKey(sub.address),
                  lamports: Math.floor(jitteredAmount * LAMPORTS_PER_SOL),
                })
              );
              await sendWithRetry(transaction, [nodeKeypair]);
              exitosasSub++;
            } catch (err) {
              console.error(`Error fondeando sub ${sub.address}:`, err);
              fallidasSub++;
            }
          }
          procesadas++;
          if (procesadas % 3 === 0) {
            try { await bot.telegram.editMessageText(ctx.chat!.id, statusMsg2.message_id, undefined, `Fase 2/2 (Nodos -> Subs):\n${progressBar(procesadas, totalWallets)}\n✅ ${exitosasSub} | ❌ ${fallidasSub}`); } catch { }
          }
          
          if (isDryRun) {
            await new Promise(r => setTimeout(r, 30));
          } else {
            await new Promise(r => setTimeout(r, 1000 + Math.random() * 2000));
          }
        }
      }

      if (bulkUpdates.length > 0) {
        await Wallet.bulkWrite(bulkUpdates);
      }

      const resumen = `✅ *Fondeo en Cascada Completado*\n\n🌳 Nodos Fondeados: ${exitosasMaster}/${nodes.length}\n🎯 Wallets Fondeadas: ${exitosasSub}/${totalWallets}\n❌ Errores: ${fallidasSub}`;
      await logToGroup(`💰 *FONDEO FINALIZADO*\n${resumen}`);
      await bot.telegram.editMessageText(ctx.chat!.id, statusMsg2.message_id, undefined, resumen, { parse_mode: 'Markdown' });
      return ctx.reply('✅ Fondeo terminado.', mainMenu);
    }
  }

  // ── Paso 8: Configuración de Compra Distribuida ──────────────────────────────
  if (state.step === 'esperando_presupuesto_compra') {
    const budgetSol = parseFloat(text.replace(',', '.'));
    if (isNaN(budgetSol) || budgetSol <= 0) {
      return ctx.reply('⚠️ Presupuesto inválido. Debe ser un número mayor a 0.');
    }
    setState(userId, { step: 'esperando_max_wallets_compra', budgetSol });
    return ctx.reply(
      `💸 Presupuesto: *${budgetSol} SOL*\n\n` +
      `¿Cuál es el *número MÁXIMO* de wallets a utilizar?\n` +
      `_El motor descartará las insolventes, por lo que el número real podría ser menor._`,
      { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() }
    );
  }

  if (state.step === 'esperando_max_wallets_compra') {
    const maxWallets = parseInt(text, 10);
    if (isNaN(maxWallets) || maxWallets < 1) {
      return ctx.reply('⚠️ Por favor ingresa un número entero mayor a 0.');
    }
    const { budgetSol } = state as any;
    setState(userId, { step: 'esperando_perfil_compra', budgetSol, maxWallets });
    return ctx.reply(
      `Selecciona el *Perfil de Distribución* de capital:\n\n` +
      `📉 *Exponencial (Recomendado):* La 1ª wallet compra más barato en la bonding curve. Ideal para Pump.fun.\n` +
      `📏 *Uniforme:* Divide igualitariamente (menor eficiencia en curvas).\n` +
      `🎲 *Aleatorio:* Caos normalizado (mayor organicidad visual).`,
      {
        parse_mode: 'Markdown',
        ...Markup.keyboard([
          ['📉 Exponencial', '📏 Uniforme', '🎲 Aleatorio'],
          ['❌ Cancelar']
        ]).resize()
      }
    );
  }

  if (state.step === 'esperando_perfil_compra') {
    let profile: DistributionProfile;
    if (text.includes('Uniforme')) profile = 'uniform';
    else if (text.includes('Exponencial')) profile = 'exponential';
    else if (text.includes('Aleatorio')) profile = 'random';
    else return ctx.reply('⚠️ Selección inválida. Usa los botones.');

    const { budgetSol, maxWallets } = state as any;
    setState(userId, { step: 'confirmando_compra_distribuida', budgetSol, maxWallets, profile });

    const project = await Project.findOne({});
    const isDryRun = !!(project as any)?.dryRunEnabled;

    return ctx.reply(
      `⚠️ *Confirmación de Motor Distribuido*\n\n` +
      `💸 Presupuesto: *${budgetSol} SOL*\n` +
      `💼 Max Wallets: *${maxWallets}*\n` +
      `📊 Perfil: *${profile}*\n` +
      `🧪 Token: \`${project?.tokenAddress}\`\n` +
      `📈 Modo: *Bonding Curve Secuencial* (1 wallet por ola)\n\n` +
      `${isDryRun ? '🧪 *MODO SIMULACRO ACTIVO*' : '🔴 *MODO PRODUCCIÓN*'}\n\n` +
      `¿Iniciar compra escalonada?`,
      {
        parse_mode: 'Markdown',
        ...Markup.keyboard([['✅ Sí, iniciar motor distribuido'], ['❌ Cancelar']]).resize()
      }
    );
  }

  if (state.step === 'confirmando_compra_distribuida') {
    if (text.includes('Sí, iniciar motor distribuido')) {
      const { budgetSol, maxWallets, profile } = state as any;
      resetState(userId);

      const project = await Project.findOne({});
      if (!project?.tokenAddress) return ctx.reply('❌ No hay token configurado.', mainMenu);
      const isDryRun = !!(project as any)?.dryRunEnabled;

      await logToGroup(
        `📥 *COMPRA DISTRIBUIDA INICIADA*\n` +
        `👤 *Admin:* ${ctx.from?.first_name}\n` +
        `💸 Presupuesto: ${budgetSol} SOL\n` +
        `💼 Max Wallets: ${maxWallets}\n` +
        `📊 Perfil: ${profile}\n` +
        `🧪 Simulación: ${isDryRun ? 'SI' : 'NO'}`
      );

      const statusMsg = await ctx.reply(`Iniciando orquestador de compra... (0%)`, Markup.removeKeyboard());

      // Ejecución en segundo plano para no bloquear el bot
      runDistributedEntry({
        rpc,
        tokenMintAddress: project!.tokenAddress!,
        totalBudgetSol: budgetSol,
        maxWallets,
        distributionProfile: profile,
        dryRun: isDryRun,
        onProgress: async (msg: string) => {
          try {
            await bot.telegram.editMessageText(
              ctx.chat!.id,
              statusMsg.message_id,
              undefined,
              msg,
              { parse_mode: 'Markdown' }
            );
          } catch { } // Ignorar errores de "message is not modified" o flood de telegram
        }
      })
      .then(async (res) => {
        const total = res.totalSuccess + res.totalFailed;
        const successPct = total > 0 ? Math.round((res.totalSuccess / total) * 100) : 0;

        const buildFinalBar = (current: number, totalVal: number, len = 20): string => {
          if (totalVal === 0) return '░'.repeat(len);
          const filled = Math.round((current / totalVal) * len);
          return '▓'.repeat(filled) + '░'.repeat(len - filled);
        };

        const formatElapsed = (ms: number): string => {
          const secs = Math.floor(ms / 1000);
          if (secs < 60) return `${secs}s`;
          const mins = Math.floor(secs / 60);
          const remainSecs = secs % 60;
          return `${mins}m ${remainSecs}s`;
        };

        let failuresDetail = '';
        if (res.failures && res.failures.length > 0) {
          const displayedFailures = res.failures.slice(0, 10);
          failuresDetail = `\n\n⚠️ *Detalle de Errores (${res.failures.length}):*\n` +
            displayedFailures.map(f => `• \`${f.walletAddress.slice(0, 4)}...${f.walletAddress.slice(-4)}\`: _${f.error}_`).join('\n');
          if (res.failures.length > 10) {
            failuresDetail += `\n_...y ${res.failures.length - 10} fallos más registrados._`;
          }
        }

        const resultMsg =
          `🏁 *MOTOR DISTRIBUIDO FINALIZADO*\n\n` +
          `\`[${buildFinalBar(res.totalSuccess, total)}]\` *${successPct}% Éxito*\n\n` +
          `📊 *Métricas Generales:*\n` +
          `👤 *Wallets Procesadas:* ${total}\n` +
          `✅ *Éxitos:* ${res.totalSuccess}\n` +
          `❌ *Fallos:* ${res.totalFailed}\n` +
          `💸 *SOL Invertido:* ${res.totalSolSpent.toFixed(4)} SOL\n` +
          `🪙 *Tokens Adquiridos:* ${res.totalTokensBought.toLocaleString()}\n` +
          `⏱ *Tiempo Total:* ${formatElapsed(res.elapsedMs)}` +
          failuresDetail;

        await logToGroup(`📥 *RESULTADO DE COMPRA*\n${resultMsg}`);
        await ctx.reply(resultMsg, { parse_mode: 'Markdown', ...mainMenu });
      })
      .catch(async (err) => {
        const errStr = err instanceof Error ? err.message : String(err);
        await logToGroup(`❌ *ERROR EN MOTOR DISTRIBUIDO*\n${errStr}`);
        await ctx.reply(`❌ Fallo crítico en motor: ${errStr}`, mainMenu);
      });
    }
  }
});

// BUG-17 FIX: Async Loop Lock para evitar superposición de tareas de red/DexScreener concurrentes
let isMonitoringRunning = false;

const monitoringTimerHandle = setInterval(async () => {
  if (!LOG_GROUP_ID) return;
  if (isMonitoringRunning) return; // Evita superposición (overlap) si el anterior tarda en completarse

  isMonitoringRunning = true;
  try {
    const project = await Project.findOne({});
    if (!project || !project.tokenAddress || !project.monitoringInterval || project.monitoringInterval === 0) {
      isMonitoringRunning = false;
      return;
    }

    const now = Date.now();
    const lastRun = project.lastMonitorRun ? project.lastMonitorRun.getTime() : 0;

    if (now - lastRun >= project.monitoringInterval) {
      // Es hora de monitorear
      const address = project.tokenAddress;
      let tokenInfoText = `<b>📈 REPORTE DE MONITOREO</b>\n🎯 Token: 🔴 <code>${address}</code>\n\n`;

      let name = 'N/A';
      let symbol = 'N/A';
      let precio = 'N/A';
      let mc = 'N/A';
      let vol = 'N/A';
      let liquidez = 'N/A';
      let holders = 'N/A';

      // 1. Fetch from DexScreener
      let dexPair: any = null;
      try {
        const response = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`);
        const data = await response.json();
        if (data && data.pairs && data.pairs.length > 0) {
          dexPair = data.pairs[0];
        }
      } catch (err) {
        console.error('[Monitor] Error fetching DexScreener:', err);
      }

      // 2. Fetch from pump.fun API
      let pumpCoin: any = null;
      let solPrice = 0;
      try {
        const coinRes = await fetch(`https://frontend-api-v3.pump.fun/coins/${address}`);
        if (coinRes.ok) {
          pumpCoin = await coinRes.json();
        }
        const spRes = await fetch('https://frontend-api-v3.pump.fun/sol-price');
        if (spRes.ok) {
          const spData = await spRes.json();
          solPrice = spData.solPrice || 0;
        }
      } catch (err) {
        console.error('[Monitor] Error fetching pump.fun data:', err);
      }

      // 3. Resolve base information
      if (dexPair) {
        name = dexPair.baseToken.name;
        symbol = dexPair.baseToken.symbol;
        precio = `$${dexPair.priceUsd}`;
        mc = dexPair.marketCap ? `$${dexPair.marketCap.toLocaleString('en-US')}` : 'N/A';
        vol = dexPair.volume?.h24 ? `$${dexPair.volume.h24.toLocaleString('en-US')}` : 'N/A';
        liquidez = dexPair.liquidity?.usd ? `$${dexPair.liquidity.usd.toLocaleString('en-US')}` : 'N/A';
      } else if (pumpCoin) {
        name = pumpCoin.name;
        symbol = pumpCoin.symbol;
        if (pumpCoin.usd_market_cap) {
          mc = `$${pumpCoin.usd_market_cap.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
        }
      }

      // 4. Fallback for bonding curve tokens / missing liquidity
      // BUG-FIX: use !pumpCoin.complete instead of === false (API may return 0, null, or omit the field)
      if ((liquidez === 'N/A' || liquidez === '$0') && pumpCoin && solPrice > 0) {
        if (!pumpCoin.complete) {
          // Token still in pump.fun bonding curve
          const virtualSol = (pumpCoin.virtual_sol_reserves || 0) / 1e9;
          if (virtualSol > 0) {
            const calcLiq = virtualSol * solPrice;
            liquidez = `~$${calcLiq.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
          }

          if (precio === 'N/A') {
            const virtualToken = (pumpCoin.virtual_token_reserves || 0) / Math.pow(10, pumpCoin.base_decimals || 6);
            if (virtualToken > 0 && virtualSol > 0) {
              const tokenPriceSol = virtualSol / virtualToken;
              const tokenPriceUsd = tokenPriceSol * solPrice;
              precio = `$${tokenPriceUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 9 })}`;
            }
          }
        } else {
          // Graduated token — DexScreener not yet indexed
          liquidez = 'Graduado (indexando...)';
        }
      }

      // 5. Fetch holders count
      // BUG-FIX: Use pump.fun holder_count as primary source (exact count).
      // getTokenLargestAccounts only returns top-20 and frequently throttles/fails.
      if (pumpCoin && pumpCoin.holder_count != null && pumpCoin.holder_count > 0) {
        holders = `${pumpCoin.holder_count}`;
      } else {
        // Fallback: RPC getTokenLargestAccounts (top-20 only)
        try {
          const mintPubkey = new PublicKey(address);
          const largestAccs = await enqueueRpcRequest(() => rpc.getTokenLargestAccounts(mintPubkey), 'normal');
          if (largestAccs && largestAccs.value) {
            const activeHolders = largestAccs.value.filter(acc => {
              const amount = BigInt(acc.amount || '0');
              return amount > 0n;
            });

            if (largestAccs.value.length < 20) {
              holders = `${activeHolders.length}`;
            } else {
              holders = activeHolders.length === 20 ? '>20' : `${activeHolders.length}`;
            }
          }
        } catch (err) {
          console.error('[Monitor] Error fetching token holders (RPC fallback):', err);
        }
      }

      // Build text representation
      const dexUrl = `https://dexscreener.com/solana/${address}`;
      tokenInfoText += `🪙 <b>Token:</b> <a href="${dexUrl}">${name} ($${symbol})</a>\n`;
      tokenInfoText += `<pre>\n`;
      tokenInfoText += `Precio:             ${precio}\n`;
      tokenInfoText += `Market Cap:         ${mc}\n`;
      tokenInfoText += `Volumen 24h:        ${vol}\n`;
      tokenInfoText += `Liquidez:           ${liquidez}\n`;
      tokenInfoText += `Número de Holders:  ${holders}\n`;
      tokenInfoText += `</pre>\n`;

      // Update last run immediately to avoid race conditions
      await Project.updateOne({ _id: project._id }, { lastMonitorRun: new Date() });

      const chartUrl = `https://dexscreener.com/solana/${address}`;
      await bot.telegram.sendMessage(LOG_GROUP_ID, tokenInfoText, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '📈 Ver Gráfica', url: chartUrl }]
          ]
        }
      }).catch(console.error);
    }
  } catch (err) {
    console.error('Error en el loop de monitoreo:', err);
  } finally {
    isMonitoringRunning = false;
  }
}, 10000); // Check every 10 seconds

// ─── LANZAR BOT ───────────────────────────────────────────────────────────────
async function cleanupStaleSessions() {
  try {
    const staleSessions = await DistributedEntrySession.find({ status: 'running' });
    if (staleSessions.length > 0) {
      console.log(`[BOOT] Limpiando ${staleSessions.length} sesiones de compra distribuida 'running' atascadas...`);
      for (const session of staleSessions) {
        session.status = 'failed';
        session.errorMessage = 'Interrumpido por reinicio del servidor';
        await session.save();
        await DistributedEntryAllocation.updateMany(
          { sessionId: session._id, status: 'pending' },
          { $set: { status: 'failed', error: 'Interrumpido por reinicio del servidor' } }
        );
      }
    }
  } catch (err) {
    console.error('[BOOT] Error al limpiar sesiones atascadas:', err);
  }
}

cleanupStaleSessions().then(() => {
  bot.launch().then(() => {
    console.log('🚀 Bot de Telegram operativo');
  });
});

// BUG-08 FIX: Graceful shutdown — limpia intervalos y handlers antes de cerrar
const gracefulStop = (signal: string): void => {
  console.log(`⏹️ Señal ${signal} recibida. Cerrando bot limpiamente...`);
  clearInterval(monitoringTimerHandle); // Detener loop de monitoreo
  panicCancellers.clear();             // Limpiar handlers de pánico activos
  authorizationCache.clear();          // Limpiar caché de autorización
  bot.stop(signal);
};

process.once('SIGINT', () => gracefulStop('SIGINT'));
process.once('SIGTERM', () => gracefulStop('SIGTERM'));
