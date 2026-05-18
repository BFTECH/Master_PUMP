import { Telegraf, Markup, Context } from 'telegraf';
import dotenv from 'dotenv';
import { Keypair, Connection, PublicKey, LAMPORTS_PER_SOL, Transaction, VersionedTransaction, SystemProgram, sendAndConfirmTransaction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import bs58 from 'bs58';
import { connectDB } from '../utils/db';
import Project from '../models/Project';
import Wallet, { decryptWalletKey } from '../models/Wallet';
import type { WalletPersona } from '../models/Wallet';
import { encrypt } from '../utils/crypto';
import { getPublicRpcStatus, getHeliusRpcStatus, getErrors429Last60s, getHeliusCredits, startRpcHealthPolling, getDelayRecommendation } from '../utils/rpcHealth';

// ─── GENERADOR DE PERSONAS ───────────────────────────────────────────────────
function getRandomPersona(): WalletPersona {
  const rand = Math.random();
  if (rand < 0.25) return 'scalper'; // 25%
  if (rand < 0.45) return 'hodler';  // 20%
  if (rand < 0.65) return 'swing';   // 20%
  if (rand < 0.80) return 'sniper';  // 15%
  if (rand < 0.95) return 'cold';    // 15%
  return 'panic';                    // 5%
}

dotenv.config();

const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');
const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');
const panicRpc = new Connection(process.env.HELIUS_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');

// ─── ADMINS AUTORIZADOS ───────────────────────────────────────────────────────
const ADMIN_IDS = [1068071475, 1100961095];

const isAdmin = (ctx: Context): boolean => {
  const userId = ctx.from?.id;
  return !!userId && ADMIN_IDS.includes(userId);
};

const inviteLinkCache = new Map<number, { url: string, expiry: number }>();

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
    try {
      const member = await ctx.telegram.getChatMember(logGroupId, userId);
      // Valid statuses for an active member
      if (['member', 'administrator', 'creator', 'restricted'].includes(member.status)) {
        isAuthorized = true;
      }
    } catch (err) {
      // User is not in the group or bot is not in the group
      isAuthorized = false;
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
  await ctx.deleteMessage().catch(() => {});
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
  | { step: 'confirmando_fondeo'; montoPorWallet: number };

const userStates = new Map<number, UserState>();

const getState = (userId: number): UserState =>
  userStates.get(userId) ?? { step: 'idle' };

const setState = (userId: number, state: UserState) =>
  userStates.set(userId, state);

const resetState = (userId: number) =>
  userStates.set(userId, { step: 'idle' });

// ─── HELPERS ──────────────────────────────────────────────────────────────────
const progressBar = (current: number, total: number, len = 10): string => {
  const pct = Math.round((current / total) * 100);
  const filled = Math.round((current / total) * len);
  return `[${'█'.repeat(filled)}${'░'.repeat(len - filled)}] ${pct}%`;
};

// ─── MENÚ PRINCIPAL ───────────────────────────────────────────────────────────
const mainMenu = Markup.keyboard([
  ['📂 Crear wallets', '👛 Ver wallets'],
  ['💰 Fondear', '⚡ Microtráfico'],
  ['🚨 Vender Todo', '📈 Auto-Monitoreo'],
  ['🔑 Wallet Maestra', '🏷️ Token a Trabajar'],
  ['🔄 Refund Master', '🗑️ Eliminar Wallets'],
  ['💣 Wipe DB', '🧪 Modo Simulacro'],
  ['🩺 Estado del Sistema', '❓ Ayuda'],
]).resize();

connectDB();

// ─── RPC HEALTH: arranca polling en el proceso del bot ────────────────────────
// Sin callback de alertas: las alertas las gestiona el worker para evitar duplicados.
// El bot sólo necesita los datos de latencia y créditos para el panel visual.
startRpcHealthPolling(undefined, 30000);

const botDescription = `🚀 Master Pump Bot v4.0 (Autonomous Agent Edition)

Motor de pumpeo para Solana.

🤖 Agent Scheduler: Ejecución paralela asíncrona.
🎭 Persona Drift: Comportamiento mutante anti-heurísticas.
💰 Cost Tracking: Estimación en tiempo real.
🌳 Árbol Fondeo: Oculta trazabilidad estructural.
🛡️ Criptografía: Cifrado AES-256-GCM.
🚨 Panic Sell: Salida de emergencia prioritaria.
👤 Propietario: @okmaya_888`;

bot.telegram.setMyDescription(botDescription).catch(err => console.error('Error setMyDescription:', err));
bot.telegram.setMyDescription(botDescription, 'es').catch(err => console.error('Error setMyDescription es:', err));
bot.telegram.setMyShortDescription('Bot avanzado para gestión de volumen y carteras en Solana.').catch(err => console.error('Error setMyShortDescription:', err));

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

// Configurar descripción del grupo de monitoreo si existe
if (LOG_GROUP_ID) {
  bot.telegram.setChatDescription(LOG_GROUP_ID, '🛡️ Centro de Auditoría y Control de Master Pump. Registro automático de operaciones, fondeos y gestión de wallets en Solana.')
    .catch(err => console.error('Error setChatDescription:', err));
}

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
  if (ms < 200)  return '🟩🟩🟩🟩🟩 EXCELENTE';
  if (ms < 600)  return '🟩🟩🟩🟨🟨 BUENA';
  if (ms < 1500) return '🟨🟨🟨🟧🟧 ACEPTABLE';
  if (ms < 3000) return '🟧🟧🟧🟥🟥 LENTA';
  return '🟥🟥🟥🟥🟥 CRÍTICA';
}

async function buildHealthPanel(): Promise<string> {
  const pub     = getPublicRpcStatus();
  const hel     = getHeliusRpcStatus();
  const err429  = await getErrors429Last60s();   // ← lee de MongoDB (compartido con worker)
  const credits = await getHeliusCredits();
  const rec     = getDelayRecommendation(err429, pub.latencyMs);

  // Lee el delay actual configurado en la BD
  const project = await Project.findOne({}).lean() as any;
  const currentDelayMin: number = project?.microtrafficDelayMin ?? 60;
  const currentDelayMax: number = project?.microtrafficDelayMax ?? 120;
  // El usuario ya tiene un preset igual o más alto → no necesita cambiar nada
  const alreadyCovered = currentDelayMin >= rec.minSec;

  // Si aún no hubo primer chequeo
  const neverChecked = pub.lastChecked.getTime() === 0;
  const secsSince = neverChecked
    ? null
    : Math.round((Date.now() - pub.lastChecked.getTime()) / 1000);

  // Créditos Helius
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

  // Errores 429 + recomendación coherente con los botones del dashboard
  let err429Block: string;
  if (err429 === 0) {
    err429Block =
      `*📊 Errores de Sobrecarga*\n` +
      `  ✅ Sin errores 429 recientes\n` +
      `  ${rec.label}\n` +
      `  ⏱️ Delay configurado: \`${currentDelayMin}s – ${currentDelayMax}s\` _(óptimo)_`;
  } else if (alreadyCovered) {
    // El delay actual ya es suficiente — no pedirle que cambie nada
    const bar = err429 <= 3 ? '🟨' : err429 <= 8 ? '🟧' : '🟥';
    err429Block =
      `*📊 Errores de Sobrecarga*\n` +
      `  ${bar} *${err429}* errores 429 en los últimos 60s\n` +
      `  ✅ Tu preset actual \`${currentDelayMin}s – ${currentDelayMax}s\` ya es adecuado\n` +
      `  _Los errores restantes son residuales — desaparecerán solos._`;
  } else {
    // El delay actual es insuficiente — recomendar subir
    const bar = err429 <= 3 ? '🟨' : err429 <= 8 ? '🟧' : '🟥';
    err429Block =
      `*📊 Errores de Sobrecarga*\n` +
      `  ${bar} *${err429}* errores 429 en los últimos 60s\n` +
      `  ${rec.label}\n\n` +
      `  🔧 *Sube al siguiente preset:*\n` +
      `  \`${rec.buttonLabel}\`\n` +
      `  _(⚡ Microtráfico → /dashboard)_`;
  }

  const timeFooter = neverChecked
    ? `🕐 _Primer chequeo en progreso..._`
    : `🕐 _Actualizado hace ${secsSince}s_`;

  return (
    `🩺 *ESTADO DEL SISTEMA*\n` +
    `${'━'.repeat(26)}\n\n` +
    `*🌐 RPC Público (Solana)*\n` +
    `  ${statusEmoji(pub.status)} ${pub.status.toUpperCase()} | ${latencyBar(pub.latencyMs)}${pub.latencyMs !== null ? ` (${pub.latencyMs}ms)` : ''}\n` +
    `  📦 Bloque: \`${pub.blockHeight?.toLocaleString() ?? 'esperando...'}\`\n\n` +
    `*🔑 RPC Emergencia (Helius)*\n` +
    `  ${statusEmoji(hel.status)} ${hel.status.toUpperCase()} | ${latencyBar(hel.latencyMs)}${hel.latencyMs !== null ? ` (${hel.latencyMs}ms)` : ''}\n` +
    `  📦 Bloque: \`${hel.blockHeight?.toLocaleString() ?? 'esperando...'}\`\n` +
    `  ${creditsLine}${usedLine}\n\n` +
    err429Block + `\n\n` +
    timeFooter
  );
}

bot.hears('🩺 Estado del Sistema', async (ctx) => {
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
        [Markup.button.callback('🌳 Fondeo y Refund', 'help_funding'), Markup.button.callback('⚡ Microtráfico', 'help_micro')],
        [Markup.button.callback('📊 Monitoreo y MC', 'help_monitor'), Markup.button.callback('🚨 Salida y Limpieza', 'help_cleanup')],
        [Markup.button.callback('🛡️ Seguridad Técnica', 'help_security')],
      ]),
    }
  );
});

bot.action('help_setup', (ctx) => {
  ctx.editMessageText(
    '⚙️ *CONFIGURACIÓN INICIAL*\n\n' +
    '• *🔑 Wallet Maestra:* Aquí vinculas la billetera que tiene el capital principal. Es la fuente de todo el fondeo.\n' +
    '• *🏷️ Token a Trabajar:* Ingresa el Mint Address (CA) del token en el que quieres generar volumen. El bot usará esta dirección para microtráfico, ventas y monitoreo.',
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

bot.action('help_micro', (ctx) => {
  ctx.editMessageText(
    '⚡ *OPERACIONES DE VOLUMEN (PERSONA ENGINE)*\n\n' +
    '• *Personas:* Cada wallet recibe un perfil aleatorio (Scalper, HODLer, Swing, Sniper, Cold, Panic) para no operar como clones y evadir heurísticas on-chain.\n' +
    '• *Random Slippage:* Cada swap usa slippage aleatorio (300-800 bps) simulando diferentes configuraciones humanas.\n' +
    '• *Human Failures:* Si una tx falla, no hay retrys inmediatos perfectos. Se descarta hasta el próximo ciclo.\n' +
    '• *Dead Cycles:* Tras operar N veces, algunas wallets "duermen" por un periodo.',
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
        [Markup.button.callback('🌳 Fondeo y Refund', 'help_funding'), Markup.button.callback('⚡ Microtráfico', 'help_micro')],
        [Markup.button.callback('📊 Monitoreo y MC', 'help_monitor'), Markup.button.callback('🚨 Salida y Limpieza', 'help_cleanup')],
        [Markup.button.callback('🛡️ Seguridad Técnica', 'help_security')],
      ]),
    }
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
    } catch {}
  }

  // Wallet network status
  const walletsCount = await Wallet.countDocuments({ type: 'sub' });
  const retiredCount = await Wallet.countDocuments({ type: 'sub', retired: true });
  const activeCount = walletsCount - retiredCount;

  const microStatus = project?.microtrafficEnabled ? '🟢 ACTIVO' : '🔴 INACTIVO';
  const monStatus = project?.monitoringInterval ? `⏱️ Cada ${(project.monitoringInterval / 1000)}s` : '⛔ OFF';
  const whaleStatus = project?.whaleAlertsEnabled !== false ? '🟢 ACTIVO' : '🔴 INACTIVO';

  // ── Presupuesto Estimado ──
  let burnRateStr = '0.00 SOL/h';
  if (project?.microtrafficEnabled && activeCount > 0) {
    const avgDelay = ((project.microtrafficDelayMin + project.microtrafficDelayMax) / 2);
    // Assuming ~0.0025 SOL per swap (gas + priority) and ~85% of active wallets operating
    const swapsPerHourPerWallet = 3600 / avgDelay;
    const estimatedSwapsPerHour = swapsPerHourPerWallet * (activeCount * 0.85);
    const estimatedBurn = estimatedSwapsPerHour * 0.0025;
    burnRateStr = `~${estimatedBurn.toFixed(3)} SOL/h`;
  }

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
    `⚡ <b>Microtráfico:</b> <code>${microStatus}</code>\n` +
    `🐳 <b>Whale Alerts:</b>  <code>${whaleStatus}</code>\n` +
    `🔥 <b>Burn Rate:</b>    <code>${burnRateStr}</code>\n` +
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
      [Markup.button.callback('🔄 Actualizar', 'refresh_dashboard')],
      [Markup.button.callback('⚙️ Config Microtráfico', 'config_micro'), Markup.button.callback('🐳 Toggle Whales', 'toggle_whales')],
    ]),
  });
});

bot.action('refresh_dashboard', async (ctx) => {
  try {
    const text = await buildDashboard();
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Actualizar', 'refresh_dashboard')],
        [Markup.button.callback('⚙️ Config Microtráfico', 'config_micro'), Markup.button.callback('🐳 Toggle Whales', 'toggle_whales')],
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
        [Markup.button.callback('🔄 Actualizar', 'refresh_dashboard')],
        [Markup.button.callback('⚙️ Config Microtráfico', 'config_micro'), Markup.button.callback('🐳 Toggle Whales', 'toggle_whales')],
      ]),
    });
    await ctx.answerCbQuery(`🐳 Whale Alerts: ${newVal ? '🟢 ACTIVADAS' : '🔴 DESACTIVADAS'}`);
  } catch { await ctx.answerCbQuery('⚠️ Error'); }
});

// ─── CONFIG MICROTRÁFICO (Inline) ─────────────────────────────────────────────
bot.action('config_micro', async (ctx) => {
  const p = await Project.findOne({});
  const status = p?.microtrafficEnabled ? '🟢 ACTIVO' : '🔴 INACTIVO';
  const delay = `${p?.microtrafficDelayMin || 10}-${p?.microtrafficDelayMax || 60}s`;
  const range = `${p?.microtrafficBuyMin || 0.001}-${p?.microtrafficBuyMax || 0.01} SOL`;
  await ctx.editMessageText(
    `⚙️ *Configuración de Microtráfico*\n\n` +
    `Estado: ${status}\n` +
    `⏱️ Delay: ${delay}\n` +
    `💰 Rango: ${range}\n\n` +
    `⚠️ *RPC Público:* Usa delay ≥ 60s\n` +
    `🔑 *RPC Privado:* Usa delay ≥ 10s`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('⏱️ 60-120s (RPC Público)', 'set_delay_60_120'), Markup.button.callback('⏱️ 120-300s (Seguro)', 'set_delay_120_300')],
        [Markup.button.callback('⏱️ 300-600s (Sobrecarga)', 'set_delay_300_600'), Markup.button.callback('⏱️ 600-800s (Crítico)', 'set_delay_600_800')],
        [Markup.button.callback('⏱️ 30-90s (RPC Privado)', 'set_delay_30_90'), Markup.button.callback('⏱️ 10-30s (RPC Premium)', 'set_delay_10_30')],
        [Markup.button.callback('💰 0.001-0.005', 'set_range_1_5'), Markup.button.callback('💰 0.005-0.01', 'set_range_5_10')],
        [Markup.button.callback('💰 0.01-0.05', 'set_range_10_50'), Markup.button.callback('💰 0.05-0.1', 'set_range_50_100')],
        [Markup.button.callback(p?.microtrafficEnabled ? '⏹ Desactivar' : '▶️ Activar', 'toggle_micro')],
        [Markup.button.callback('◀️ Volver', 'refresh_dashboard')],
      ]),
    }
  );
  await ctx.answerCbQuery();
});

bot.action(/set_delay_(\d+)_(\d+)/, async (ctx) => {
  const min = parseInt(ctx.match![1]); const max = parseInt(ctx.match![2]);
  await Project.findOneAndUpdate({}, { microtrafficDelayMin: min, microtrafficDelayMax: max }, { upsert: true });
  await logToGroup(`⚙️ Delay microtráfico: ${min}-${max}s`);
  await ctx.answerCbQuery(`✅ Delay: ${min}-${max}s`);
  await (ctx as any).callbackQuery && ctx.editMessageText('⚙️ Configuración guardada. Presiona Volver.', { ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'config_micro')]]) });
});

bot.action(/set_range_(\d+)_(\d+)/, async (ctx) => {
  const map: Record<string, [number,number]> = {'1_5':[0.001,0.005],'5_10':[0.005,0.01],'10_50':[0.01,0.05],'50_100':[0.05,0.1]};
  const key = `${ctx.match![1]}_${ctx.match![2]}`;
  const [bMin, bMax] = map[key] || [0.001, 0.01];
  await Project.findOneAndUpdate({}, { microtrafficBuyMin: bMin, microtrafficBuyMax: bMax }, { upsert: true });
  await logToGroup(`⚙️ Rango microtráfico: ${bMin}-${bMax} SOL`);
  await ctx.answerCbQuery(`✅ Rango: ${bMin}-${bMax} SOL`);
  await ctx.editMessageText('⚙️ Configuración guardada. Presiona Volver.', { ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'config_micro')]]) });
});

bot.action('toggle_micro', async (ctx) => {
  const p = await Project.findOne({});
  const newVal = !(p?.microtrafficEnabled);

  if (newVal) { // Intentando activar
    if (!p?.tokenAddress) {
      await ctx.answerCbQuery('❌ Error: Configura un Token a Trabajar primero.', { show_alert: true });
      return;
    }
    const walletCount = await Wallet.countDocuments({ type: 'sub' });
    if (walletCount === 0) {
      await ctx.answerCbQuery('❌ Error: No hay wallets secundarias creadas.', { show_alert: true });
      return;
    }
  }

  await Project.findOneAndUpdate({}, { microtrafficEnabled: newVal }, { upsert: true });
  await logToGroup(`⚡ Microtráfico ${newVal ? 'ACTIVADO' : 'DESACTIVADO'}`);
  await ctx.answerCbQuery(newVal ? '▶️ Activado' : '⏹ Desactivado');
  // Refresh config view
  const p2 = await Project.findOne({});
  const status = p2?.microtrafficEnabled ? '🟢 ACTIVO' : '🔴 INACTIVO';
  await ctx.editMessageText(`⚙️ *Microtráfico: ${status}*`, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([[Markup.button.callback('◀️ Volver', 'config_micro')]]),
  });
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
    const subs   = wallets.filter(w => w.type !== 'master');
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

// ─── FONDEAR ──────────────────────────────────────────────────────────────────
bot.hears('💰 Fondear', async (ctx) => {
  const masterWallet = await Wallet.findOne({ type: 'master' });
  if (!masterWallet) {
    return ctx.reply('❌ No tienes configurada la *Wallet Maestra*. Por favor, configúrala primero en el menú.', { parse_mode: 'Markdown' });
  }

  const walletCount = await Wallet.countDocuments({ type: { $ne: 'master' } });
  if (walletCount === 0) {
    return ctx.reply('❌ No hay wallets generadas para fondear. Crea algunas wallets primero.');
  }

  setState(ctx.from!.id, { step: 'esperando_monto_fondeo' });
  ctx.reply(`💰 *Fondear Wallets*\n\nTienes *${walletCount}* wallets generadas.\n\n¿Cuánto SOL deseas enviar a *CADA UNA* de ellas?\n\n(Ejemplo: 0.1)`, { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() });
});

// ─── MICROTRÁFICO ───────────────────────────────────────────────────────────
bot.hears('⚡ Microtráfico', async (ctx) => {
  const p = await Project.findOne({});
  const status = p?.microtrafficEnabled ? '🟢 ACTIVO' : '🔴 INACTIVO';
  ctx.reply(`⚡ *Microtráfico: ${status}*\n\nUsa /dashboard para configurar delays, rangos y activar/desactivar.`, { parse_mode: 'Markdown', ...mainMenu });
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

  const subs = await Wallet.find({ type: 'sub' });
  if (subs.length === 0) return ctx.reply('❌ No hay wallets sub.', mainMenu);

  let nodes = await Wallet.find({ type: 'node' });
  if (nodes.length === 0) {
     const kp = Keypair.generate();
     const nw = new Wallet({ address: kp.publicKey.toBase58(), privateKey: bs58.encode(kp.secretKey), type: 'node', label: `Node 1` });
     await nw.save();
     nodes.push(nw);
  }

  const masterPK = decryptWalletKey(masterW.privateKey);
  const masterPub = Keypair.fromSecretKey(bs58.decode(masterPK)).publicKey;
  
  await ctx.reply(`🔄 Iniciando Refund en Cascada (Subs -> Nodos -> Master)...`);
  const statusMsg1 = await ctx.reply(`Fase 1/2 (Subs -> Nodos): 0%`);

  let okSub = 0, failSub = 0, procesadas = 0;

  for (let i = 0; i < subs.length; i++) {
    const node = nodes[i % nodes.length];
    const nodePub = new PublicKey(node.address);
    try {
      const pk = decryptWalletKey(subs[i].privateKey);
      const kp = Keypair.fromSecretKey(bs58.decode(pk));
      const bal = await rpc.getBalance(kp.publicKey);
      if (bal > 5000) {
        const lamports = bal - 5000;
        const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: nodePub, lamports }));
        await sendAndConfirmTransaction(rpc, tx, [kp]);
        okSub++;
      }
    } catch { failSub++; }

    procesadas++;
    if (procesadas % 5 === 0) {
      try { await bot.telegram.editMessageText(ctx.chat!.id, statusMsg1.message_id, undefined, `Fase 1/2 (Subs -> Nodos):\n${progressBar(procesadas, subs.length)}\n✅ ${okSub} | ❌ ${failSub}`); } catch {}
    }
    // Jitter: 500ms - 1500ms
    await new Promise(r => setTimeout(r, 500 + Math.random() * 1000));
  }

  await ctx.reply(`🌳 Fase 1 Completada. Iniciando Fase 2 (Nodos -> Master)...`);
  const statusMsg2 = await ctx.reply(`Fase 2/2 (Nodos -> Master): 0%`);

  let okNode = 0, failNode = 0, totalSol = 0;

  for (let i = 0; i < nodes.length; i++) {
    try {
      const pk = decryptWalletKey(nodes[i].privateKey);
      const kp = Keypair.fromSecretKey(bs58.decode(pk));
      const bal = await rpc.getBalance(kp.publicKey);
      if (bal > 5000) {
        const lamports = bal - 5000;
        const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: masterPub, lamports }));
        await sendAndConfirmTransaction(rpc, tx, [kp]);
        totalSol += lamports / LAMPORTS_PER_SOL;
        okNode++;
      }
    } catch { failNode++; }
    
    try { await bot.telegram.editMessageText(ctx.chat!.id, statusMsg2.message_id, undefined, `Fase 2/2 (Nodos -> Master):\n${progressBar(i + 1, nodes.length)}\n✅ ${okNode} | ❌ ${failNode}`); } catch {}
    // Jitter: 1s - 3s
    await new Promise(r => setTimeout(r, 1000 + Math.random() * 2000));
  }

  const res = `🔄 *Refund en Cascada Completado*\n\n✅ Subs limpiadas: ${okSub}/${subs.length}\n✅ Nodos vaciados: ${okNode}/${nodes.length}\n💰 Total a Master: ${totalSol.toFixed(4)} SOL`;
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

bot.hears('🛑 TODO EL SALDO DE TODAS LAS WALLETS SERA VENDIDO', async (ctx) => {
  await logToGroup(`⚠️ *VENTA DE EMERGENCIA* iniciada por ${ctx.from?.first_name}`);
  const subs = await Wallet.find({ type: 'sub' });
  const project = await Project.findOne({});
  if (!project?.tokenAddress) return ctx.reply('❌ No hay token configurado.', mainMenu);

  const isDryRun = !!(project as any).dryRunEnabled;
  const total = subs.length;

  // Ocultar el teclado inferior de confirmación
  const hideMsg = await ctx.reply('⏳ Preparando sistema...', Markup.removeKeyboard());
  setTimeout(() => ctx.deleteMessage(hideMsg.message_id).catch(() => {}), 2000);

  // Panel de estado inicial
  const statusMsg = await ctx.reply(
    `🚨 *VENTA DE EMERGENCIA${isDryRun ? ' — SIMULACRO' : ''}*\n` +
    `${'━'.repeat(28)}\n` +
    `⏳ Iniciando liquidación de *${total}* wallets...\n\n` +
    `${progressBar(0, total)}\n` +
    `✅ Exitosas: \`0\`  ❌ Fallidas: \`0\`\n` +
    `🔄 Procesando wallet #1...`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard([[Markup.button.callback('🛑 Cancelar', 'cancel_panic')]]) }
  );

  let cancelled = false;
  bot.action('cancel_panic', async (c) => { cancelled = true; await c.answerCbQuery('🛑 Cancelando...'); });

  // ── DETENER PROCESOS EN SEGUNDO PLANO ─────────────────────────────────────
  await Project.findOneAndUpdate({}, {
    microtrafficEnabled: false,
    monitoringInterval: 0,
    whaleAlertsEnabled: false
  });
  await logToGroup(`⚠️ *SISTEMA EN MODO PÁNICO*\nMicrotráfico, Monitoreo y Whale Alerts detenidos automáticamente.`);

  // ── DESACOPLAMOS PARA EVITAR TIMEOUT 90s DE TELEGRAF ──────────────────────
  (async () => {
    let ok = 0;
    let fail = 0;
    let totalTokensSoldRaw = 0;
    let totalSolanaCollected = 0;
    let totalRetries = 0;
    const errors: { wallet: string; cause: string }[] = [];
    const startTime = Date.now();

    // Obtener decimales del token para el reporte final
    let decimals = 6;
    try {
      const mintInfo = await panicRpc.getParsedAccountInfo(new PublicKey(project.tokenAddress!));
      decimals = (mintInfo.value?.data as any)?.parsed?.info?.decimals ?? 6;
    } catch {}

    const buildPanel = (currentIdx: number, currentAddr?: string): string => {
      const done = ok + fail;
      const elapsed = Math.round((Date.now() - startTime) / 1000);
      const speed = done > 0 ? (done / elapsed).toFixed(2) : '—';
      const remaining = total - done;
      const etaSec = done > 0 ? Math.round(remaining / (done / elapsed)) : '—';

      const errorLines = errors.slice(-5).map(e =>
        `  ❌ \`${e.wallet.slice(0, 10)}…\` — ${e.cause}`
      ).join('\n');

      return (
        `🚨 *VENTA DE EMERGENCIA${isDryRun ? ' — SIMULACRO' : ''}*\n` +
        `${'━'.repeat(28)}\n` +
        `${progressBar(Math.min(done, total), total)}\n\n` +
        `*📊 Progreso:* \`${done}/${total}\` wallets\n` +
        `✅ Exitosas: \`${ok}\`  ❌ Fallidas: \`${fail}\`\n\n` +
        `*⚡ Velocidad:* \`${speed} wallets/s\`\n` +
        `*⏱️ Tiempo:* \`${elapsed}s\` transcurridos${etaSec !== '—' ? ` | ETA: ~\`${etaSec}s\`` : ''}\n\n` +
        (currentAddr ? `*🔄 Procesando:* \`${currentAddr.slice(0, 14)}…\` (#${currentIdx + 1})\n` : '') +
        (errors.length > 0
          ? `\n*🚫 Últimos errores (${errors.length} total):*\n${errorLines}`
          : `\n✅ _Sin errores hasta ahora_`)
      );
    };

    let lastEditTime = 0;
    const safeEdit = (text: string) => {
      const now = Date.now();
      if (now - lastEditTime < 3000) return; // Máximo 1 edición cada 3s (anti-429 Telegram)
      lastEditTime = now;
      bot.telegram.editMessageText(ctx.chat!.id, statusMsg.message_id, undefined, text, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([[Markup.button.callback('🛑 Cancelar', 'cancel_panic')]]),
      }).catch(() => {});
    };

    const chunkSize = 5;
    for (let i = 0; i < subs.length; i += chunkSize) {
      if (cancelled) break;
      const chunk = subs.slice(i, i + chunkSize);

      for (let j = 0; j < chunk.length; j++) {
        if (cancelled) break;
        const wallet = chunk[j];
        const walletIdx = i + j;

        // Actualizar panel en cada wallet
        safeEdit(buildPanel(walletIdx, wallet.address));

        try {
          const pk = decryptWalletKey(wallet.privateKey);
          const kp = Keypair.fromSecretKey(bs58.decode(pk));

          let tokenBalance = '0';
          if (isDryRun) {
            tokenBalance = '1000000000';
          } else {
            const tokAccts = await panicRpc.getTokenAccountsByOwner(kp.publicKey, { programId: TOKEN_PROGRAM_ID });
            if (!tokAccts.value.length) {
              fail++;
              errors.push({ wallet: wallet.address, cause: 'Sin cuenta de token' });
              continue;
            }
            const balance = await panicRpc.getTokenAccountBalance(tokAccts.value[0].pubkey);
            if (!balance.value.uiAmount || balance.value.uiAmount <= 0) {
              fail++;
              errors.push({ wallet: wallet.address, cause: 'Balance = 0' });
              continue;
            }
            tokenBalance = balance.value.amount;
          }

          let sold = false;
          const slippages = [1000, 2000, 4000]; // 10%, 20%, 40% — escalating panic exit

          for (const slip of slippages) {
            totalRetries++; // Contar el intento/reintento
            try {
              const quoteR = await fetch(`https://api.jup.ag/swap/v1/quote?inputMint=${project.tokenAddress}&outputMint=So11111111111111111111111111111111111111112&amount=${tokenBalance}&slippageBps=${slip}`);
              const quote = await quoteR.json();
              if (!quote || quote.error) continue;

              const expectedSol = Number(quote.outAmount) / LAMPORTS_PER_SOL;

              if (isDryRun) {
                ok++; 
                sold = true; 
                totalTokensSoldRaw += Number(tokenBalance);
                totalSolanaCollected += expectedSol;
                break; 
              }

              const swapR = await fetch('https://api.jup.ag/swap/v1/swap', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  quoteResponse: quote,
                  userPublicKey: kp.publicKey.toBase58(),
                  wrapAndUnwrapSol: true,
                  prioritizationFeeLamports: 100000, // Alta prioridad para emergencia
                }),
              });
              const swap = await swapR.json();
              if (!swap.swapTransaction) continue;

              // Fix: Jupiter v1 retorna VersionedTransaction
              const txBuf = Buffer.from(swap.swapTransaction, 'base64');
              let sig: string;
              try {
                const vTx = VersionedTransaction.deserialize(txBuf);
                vTx.sign([kp]);
                sig = await panicRpc.sendRawTransaction(vTx.serialize(), { maxRetries: 3 });
              } catch {
                const tx = Transaction.from(txBuf);
                tx.sign(kp);
                sig = await panicRpc.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
              }

              const bh = await panicRpc.getLatestBlockhash('confirmed');
              await panicRpc.confirmTransaction({ signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, 'confirmed');

              ok++;
              sold = true;
              totalTokensSoldRaw += Number(tokenBalance);
              totalSolanaCollected += expectedSol;
              break;
            } catch (e: any) {
              console.error(`Panic retry slip ${slip}:`, e);
              if (slip === 4000) {
                // Último intento fallido — registrar causa real
                const cause = String(e?.message || e).includes('429')
                  ? 'RPC 429'
                  : String(e?.message || e).slice(0, 30);
                errors.push({ wallet: wallet.address, cause });
              }
            }
          }
          if (!sold && !isDryRun) fail++;

          await new Promise(r => setTimeout(r, 600 + Math.random() * 400));
        } catch (e: any) {
          fail++;
          errors.push({ wallet: wallet.address, cause: String(e?.message || e).slice(0, 30) });
        }
      }

      // Pausa entre chunks
      if (i + chunkSize < subs.length && !cancelled) {
        await new Promise(r => setTimeout(r, 3000));
      }
    }

    // Panel final (Para Empleados y Administrador)
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    const finalTokensSold = totalTokensSoldRaw / Math.pow(10, decimals);
    // El primer intento no es un reintento, calculamos cuántos fueron reintentos extra
    const extraRetries = Math.max(0, totalRetries - (ok + fail)); 

    const summary =
      `🚨 *REPORTE FINAL: VENTA DE EMERGENCIA${isDryRun ? ' (SIMULACRO)' : ''}*\n` +
      `${'━'.repeat(28)}\n` +
      `✅ *Wallets Exitosas:* \`${ok}/${total}\`\n` +
      `❌ *Wallets Fallidas:* \`${fail}/${total}\`\n\n` +
      `🪙 *Tokens Vendidos:* \`${finalTokensSold.toLocaleString(undefined, { maximumFractionDigits: 2 })}\`\n` +
      `💰 *Solana Recaudada:* \`~${totalSolanaCollected.toFixed(4)} SOL\`\n\n` +
      `⏱️ *Tiempo Empleado:* \`${elapsed}s\`\n` +
      `⚡ *Velocidad:* \`${(total / elapsed).toFixed(2)} w/s\`\n` +
      `🔄 *Reintentos:* \`${extraRetries}\`\n` +
      `🚫 *Errores:* \`${errors.length}\`\n` +
      (cancelled ? `\n🛑 _Cancelado por el usuario en wallet ${ok + fail}/${total}_` : '') +
      `\n⚠️ _Microtráfico, Monitoreo y Whale Alerts continúan DETENIDOS._`;

    await logToGroup(summary);
    await bot.telegram.editMessageText(ctx.chat!.id, statusMsg.message_id, undefined, summary, { parse_mode: 'Markdown' }).catch(() => {});
  })();
});


// ─── CONFIGURAR MASTER PK ─────────────────────────────────────────────────────
bot.hears('🔑 Wallet Maestra', (ctx) => {
  setState(ctx.from!.id, { step: 'esperando_master_pk' });
  ctx.reply(
    '🔑 Envía la *Private Key* de la Master Wallet (formato Base58 o array):\n\n⚠️ Nunca compartas esta clave con nadie.',
    { parse_mode: 'Markdown', ...Markup.keyboard([['❌ Cancelar']]).resize() }
  );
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
        // Build all keypairs in memory first (fast, no DB yet)
        const docs = [];
        for (let i = 0; i < cantidad; i++) {
          const keypair = Keypair.generate();
          const address = keypair.publicKey.toBase58();
          const privateKey = bs58.encode(keypair.secretKey);
          const persona = getRandomPersona();
          docs.push({ address, privateKey, type: 'sub', persona, label: `wallet-${Date.now()}-${i}` });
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
      try {
        await Wallet.findOneAndUpdate(
          { type: 'master' },
          { privateKey: text, address: 'master-pending', type: 'master', label: 'Master Wallet' },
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
          } catch(e) {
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
      
      await ctx.reply(`⏳ Iniciando Árbol de Fondeo (Funding Tree v3.0)...\nCreando/asignando ${numNodes} nodos intermedios para ofuscar transferencias a ${totalWallets} wallets.`);
      await logToGroup(`💰 *FONDEO INICIADO (STEALTH)*\n👤 *Admin:* ${ctx.from?.first_name}\n📦 ${montoPorWallet} SOL x ${totalWallets} wallets.\n🌳 Nodos Intermedios: ${numNodes}`);

      const statusMsg = await ctx.reply(`Fase 1/2 (Master -> Nodos): 0%`);
      
      // Get or create nodes
      const existingNodes = await Wallet.find({ type: 'node' });
      let nodes = [...existingNodes];
      while (nodes.length < numNodes) {
        const kp = Keypair.generate();
        const nw = new Wallet({ address: kp.publicKey.toBase58(), privateKey: bs58.encode(kp.secretKey), type: 'node', label: `Node ${nodes.length + 1}` });
        await nw.save();
        nodes.push(nw);
      }
      nodes = nodes.slice(0, numNodes);

      const masterPK = decryptWalletKey(masterWallet.privateKey);
      const masterKeypair = Keypair.fromSecretKey(bs58.decode(masterPK));

      let exitosasMaster = 0;
      let fallidasMaster = 0;

      const nodeFunds = [];
      for (let i = 0; i < nodes.length; i++) {
        const assignedSubs = targetWallets.slice(i * clusterSize, (i + 1) * clusterSize);
        // Estimate fees + tiny bit of dust
        const totalNeeded = (montoPorWallet * assignedSubs.length) + (0.00005 * assignedSubs.length) + 0.002; 
        
        try {
          const transaction = new Transaction().add(
            SystemProgram.transfer({
              fromPubkey: masterKeypair.publicKey,
              toPubkey: new PublicKey(nodes[i].address),
              lamports: Math.floor(totalNeeded * LAMPORTS_PER_SOL),
            })
          );
          await sendAndConfirmTransaction(rpc, transaction, [masterKeypair]);
          exitosasMaster++;
        } catch (err) {
          console.error(`Error fondeando nodo ${nodes[i].address}:`, err);
          fallidasMaster++;
        }
        nodeFunds.push({ node: nodes[i], subs: assignedSubs });
        
        try { await bot.telegram.editMessageText(ctx.chat!.id, statusMsg.message_id, undefined, `Fase 1/2 (Master -> Nodos):\n${progressBar(i + 1, nodes.length)}\n✅ ${exitosasMaster} | ❌ ${fallidasMaster}`); } catch {}
        // Jitter: 500ms - 2000ms delay
        await new Promise(r => setTimeout(r, 500 + Math.random() * 1500));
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

      for (const group of nodeFunds) {
        const nodePK = decryptWalletKey(group.node.privateKey);
        const nodeKeypair = Keypair.fromSecretKey(bs58.decode(nodePK));

        for (const sub of group.subs) {
          try {
            const transaction = new Transaction().add(
              SystemProgram.transfer({
                fromPubkey: nodeKeypair.publicKey,
                toPubkey: new PublicKey(sub.address),
                lamports: Math.floor(montoPorWallet * LAMPORTS_PER_SOL),
              })
            );
            await sendAndConfirmTransaction(rpc, transaction, [nodeKeypair]);
            exitosasSub++;
          } catch (err) {
            console.error(`Error fondeando sub ${sub.address}:`, err);
            fallidasSub++;
          }
          procesadas++;
          if (procesadas % 3 === 0) {
            try { await bot.telegram.editMessageText(ctx.chat!.id, statusMsg2.message_id, undefined, `Fase 2/2 (Nodos -> Subs):\n${progressBar(procesadas, totalWallets)}\n✅ ${exitosasSub} | ❌ ${fallidasSub}`); } catch {}
          }
          // Jitter: 1s - 3s
          await new Promise(r => setTimeout(r, 1000 + Math.random() * 2000));
        }
      }

      const resumen = `✅ *Fondeo en Cascada Completado*\n\n🌳 Nodos Fondeados: ${exitosasMaster}/${nodes.length}\n🎯 Wallets Fondeadas: ${exitosasSub}/${totalWallets}\n❌ Errores: ${fallidasSub}`;
      await logToGroup(`💰 *FONDEO FINALIZADO*\n${resumen}`);
      await bot.telegram.editMessageText(ctx.chat!.id, statusMsg2.message_id, undefined, resumen, { parse_mode: 'Markdown' });
      return ctx.reply('✅ Fondeo terminado.', mainMenu);
    }
  }
});

// ─── BACKGROUND LOOP DE MONITOREO ──────────────────────────────────────────────
setInterval(async () => {
  if (!LOG_GROUP_ID) return;
  
  try {
    const project = await Project.findOne({});
    if (!project || !project.tokenAddress || !project.monitoringInterval || project.monitoringInterval === 0) {
      return;
    }

    const now = Date.now();
    const lastRun = project.lastMonitorRun ? project.lastMonitorRun.getTime() : 0;

    if (now - lastRun >= project.monitoringInterval) {
      // Es hora de monitorear
      const address = project.tokenAddress;
      let tokenInfoText = `<b>📊 REPORTE AUTOMÁTICO DE MONITOREO</b>\n🎯 Token: <code>${address}</code>\n\n`;
      
      try {
        const response = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`);
        const data = await response.json();
        if (data && data.pairs && data.pairs.length > 0) {
          const pair = data.pairs[0];
          const precio = `$${pair.priceUsd}`;
          const mc = pair.marketCap ? `$${pair.marketCap.toLocaleString('en-US')}` : 'N/A';
          const vol = pair.volume?.h24 ? `$${pair.volume.h24.toLocaleString('en-US')}` : 'N/A';
          const liquidez = pair.liquidity?.usd ? `$${pair.liquidity.usd.toLocaleString('en-US')}` : 'N/A';

          tokenInfoText += `🪙 <b>Token:</b> ${pair.baseToken.name} (${pair.baseToken.symbol})\n`;
          tokenInfoText += `<pre>\n`;
          tokenInfoText += `Precio:     ${precio}\n`;
          tokenInfoText += `Market Cap: ${mc}\n`;
          tokenInfoText += `Volumen 24h:${vol}\n`;
          tokenInfoText += `Liquidez:   ${liquidez}\n`;
          tokenInfoText += `</pre>\n`;
        } else {
          tokenInfoText += `⚠️ Token no encontrado en DexScreener.\n`;
        }
      } catch (err) {
        tokenInfoText += `⚠️ No se pudo obtener información en este momento.\n`;
      }

      // Update last run immediately to avoid race conditions
      await Project.updateOne({ _id: project._id }, { lastMonitorRun: new Date() });

      await bot.telegram.sendMessage(LOG_GROUP_ID, tokenInfoText, { parse_mode: 'HTML' }).catch(console.error);
    }
  } catch (err) {
    console.error('Error en el loop de monitoreo:', err);
  }
}, 10000); // Check every 10 seconds

// ─── LANZAR BOT ───────────────────────────────────────────────────────────────
bot.launch().then(() => {
  console.log('🚀 Bot de Telegram operativo');
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
