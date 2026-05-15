import { Telegraf, Markup, Context } from 'telegraf';
import dotenv from 'dotenv';
import { Keypair, Connection, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import bs58 from 'bs58';
import { connectDB } from '../utils/db';
import Project from '../models/Project';
import Wallet from '../models/Wallet';

dotenv.config();

const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');
const rpc = new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com');

// ─── ADMINS AUTORIZADOS ───────────────────────────────────────────────────────
const ADMIN_IDS = [1068071475, 1100961095];

const isAdmin = (ctx: Context): boolean => {
  const userId = ctx.from?.id;
  return !!userId && ADMIN_IDS.includes(userId);
};

// Middleware global de autorización
bot.use(async (ctx, next) => {
  if (!isAdmin(ctx)) {
    await ctx.reply('🚫 Acceso denegado. No tienes permisos para usar este bot.');
    return;
  }
  return next();
});

// ─── ESTADO DE CONVERSACIÓN POR USUARIO ──────────────────────────────────────
type UserState =
  | { step: 'idle' }
  | { step: 'esperando_cantidad_wallets' }
  | { step: 'confirmando_wallets'; cantidad: number }
  | { step: 'esperando_master_pk' }
  | { step: 'esperando_token_address' }
  | { step: 'esperando_intervalo_monitoreo' };

const userStates = new Map<number, UserState>();

const getState = (userId: number): UserState =>
  userStates.get(userId) ?? { step: 'idle' };

const setState = (userId: number, state: UserState) =>
  userStates.set(userId, state);

const resetState = (userId: number) =>
  userStates.set(userId, { step: 'idle' });

// ─── MENÚ PRINCIPAL ───────────────────────────────────────────────────────────
const mainMenu = Markup.keyboard([
  ['📂 Crear wallets', '👛 Ver wallets'],
  ['🗑️ Eliminar todas las wallets'],
  ['💰 Fondear', '⚡ Generar microtráfico'],
  [`🚨 VENTA DE EMERGENCIA`, '📈 Auto-Monitoreo'],
  ['🔑 Wallet Maestra', '🏷️ Token a Trabajar'],
]).resize();

connectDB();

// ─── CONFIGURACIÓN DE DESCRIPCIÓN OFICIAL ────────────────────────────────────
const botDescription = `🚀 Master Pump Bot v1.0

Este sistema está diseñado para la gestión algorítmica y automatizada de tokens en la red de Solana (Pump.fun).

¿Qué puede hacer el sistema?
🔹 Gestión Masiva: Generación y control de hasta 1300 carteras secundarias.
🔹 Distribución Inteligente: Fondeo automatizado desde una Cartera Maestra.
🔹 Generación de Volumen: Simulación de microtráfico para mejorar métricas.
🔹 Seguimiento Real: Monitoreo de saldos y estado del proyecto.
🔹 Seguridad Crítica: VENTA DE EMERGENCIA instantánea.`;

bot.telegram.setMyDescription(botDescription).catch(err => console.error('Error setMyDescription:', err));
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
  const welcomeMsg = `🚀 *Master Pump Bot v1.0*\n\n` +
    `Este sistema permite la gestión automatizada de tokens en Solana.\n\n` +
    `*Capacidades principales:*\n` +
    `🔹 *Gestión Masiva*: Hasta 1300 carteras secundarias.\n` +
    `🔹 *Distribución*: Fondeo automatizado desde la Cartera Maestra.\n` +
    `🔹 *Volumen*: Generación de microtráfico algorítmico.\n` +
    `🔹 *Monitoreo*: Saldo y estado en tiempo real.\n` +
    `🔹 *Seguridad*: VENTA DE EMERGENCIA global.\n\n` +
    `👤 *Admin:* ${ctx.from?.first_name}\n` +
    `🆔 *Tu ID:* \`${ctx.from?.id}\`\n` +
    `📍 *Chat ID:* \`${ctx.chat?.id}\`\n\n` +
    `Elija una opción del menú para comenzar:`;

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
  await ctx.reply('⏳ Consultando wallets y saldos...');
  try {
    const wallets = await Wallet.find({}).lean();
    if (wallets.length === 0) {
      return ctx.reply('ℹ️ No hay wallets creadas aún.', mainMenu);
    }

    let mensaje = `👛 *Wallets Creadas (${wallets.length})*\n\n`;
    for (let i = 0; i < wallets.length; i++) {
      const w = wallets[i];
      let saldo = '–';
      try {
        const pubkey = new PublicKey(w.address);
        const lamports = await rpc.getBalance(pubkey);
        saldo = (lamports / LAMPORTS_PER_SOL).toFixed(4) + ' SOL';
      } catch (_) {}
      const tipo = w.type === 'master' ? '👑 Master' : `#${i}`;
      mensaje += `${tipo}\n📬 \`${w.address}\`\n💰 ${saldo}\n\n`;

      // Telegram limita mensajes a 4096 chars, enviamos por partes si es necesario
      if (mensaje.length > 3500) {
        await ctx.reply(mensaje, { parse_mode: 'Markdown' });
        mensaje = '';
      }
    }
    if (mensaje.trim().length > 0) {
      await ctx.reply(mensaje, { parse_mode: 'Markdown', ...mainMenu });
    } else {
      await ctx.reply('✅ Listado completo.', mainMenu);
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
  ctx.reply('💰 Función de fondeo en desarrollo... (Wallet Maestra validada)');
});

// ─── GENERAR MICROTRÁFICO ─────────────────────────────────────────────────────
bot.hears('⚡ Generar microtráfico', (ctx) =>
  ctx.reply('⚡ Función de generación de microtráfico en desarrollo...')
);

// ─── ELIMINAR TODAS LAS WALLETS ───────────────────────────────────────────────
bot.hears('🗑️ Eliminar todas las wallets', (ctx) => {
  ctx.reply(
    '🗑️ *ELIMINAR TODAS LAS WALLETS*\n\n⚠️ ¡Atención! Esta acción borrará todas las wallets generadas de la base de datos de forma irreversible. Perderás el acceso a los fondos si no tienes las llaves privadas respaldadas.\n\n¿Estás seguro?',
    {
      parse_mode: 'Markdown',
      ...Markup.keyboard([
        ['✅ Sí, eliminar TODAS las wallets'],
        ['❌ Cancelar']
      ]).resize()
    }
  );
});

bot.hears('✅ Sí, eliminar TODAS las wallets', async (ctx) => {
  try {
    const result = await Wallet.deleteMany({ type: { $ne: 'master' } });
    await logToGroup(`⚠️ *ALERTA*\n👤 *Admin:* ${ctx.from?.first_name}\n🗑️ Ha eliminado todas las wallets generadas (${result.deletedCount} wallets eliminadas).`);
    ctx.reply(`✅ Operación completada.\nSe han eliminado ${result.deletedCount} wallets de la base de datos.`, mainMenu);
  } catch (error) {
    console.error('Error al eliminar wallets:', error);
    ctx.reply('❌ Ocurrió un error al intentar eliminar las wallets.', mainMenu);
  }
});

// ─── AUTO-MONITOREO ──────────────────────────────────────────────────────────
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

// ─── VENTA DE EMERGENCIA ──────────────────────────────────────────────────────
bot.hears('🚨 VENTA DE EMERGENCIA', (ctx) => {
  ctx.reply(
    '🚨 *VENTA DE EMERGENCIA*\n\n⚠️ ¡Atención! Esta acción venderá todas las posiciones en todas las carteras de forma inmediata.\n\n¿Estás seguro?',
    {
      parse_mode: 'Markdown',
      ...Markup.keyboard([
        ['🛑 TODO EL SALDO DE TODAS LAS WALLETS SERA VENDIDO'],
        ['❌ Cancelar']
      ]).resize()
    }
  );
});

bot.hears('🛑 TODO EL SALDO DE TODAS LAS WALLETS SERA VENDIDO', async (ctx) => {
  await logToGroup(`⚠️ *ALERTA DE EMERGENCIA*\n👤 *Admin:* ${ctx.from?.first_name}\n🧨 Ha ejecutado la *VENTA DE EMERGENCIA GLOBAL*.`);
  ctx.reply('🧨 Iniciando liquidación global... (Función en desarrollo)', mainMenu);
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
        const creadas: string[] = [];
        for (let i = 0; i < cantidad; i++) {
          const keypair = Keypair.generate();
          const address = keypair.publicKey.toBase58();
          const privateKey = bs58.encode(keypair.secretKey);
          await Wallet.create({ address, privateKey, type: 'sub', label: `wallet-${Date.now()}-${i}` });
          creadas.push(address);
        }
        await logToGroup(`👤 *Admin:* ${ctx.from?.first_name}\n📂 Generó *${cantidad}* nuevas wallets secundarias.`);
        let resumen = `✅ *${cantidad} Wallet(s) creada(s) exitosamente:*\n\n`;
        creadas.forEach((addr, i) => {
          resumen += `${i + 1}. \`${addr}\`\n`;
        });
        await ctx.reply(resumen, { parse_mode: 'Markdown', ...mainMenu });
      } catch (error) {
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
      let tokenInfoText = `📊 *REPORTE AUTOMÁTICO DE MONITOREO*\n🏷️ Token: \`${address}\`\n\n`;
      let imageUrl = '';
      
      try {
        const response = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${address}`);
        const data = await response.json();
        if (data && data.pairs && data.pairs.length > 0) {
          const pair = data.pairs[0];
          tokenInfoText += `🪙 *Token:* ${pair.baseToken.name} (${pair.baseToken.symbol})\n`;
          tokenInfoText += `💵 *Precio:* $${pair.priceUsd}\n`;
          tokenInfoText += `📊 *Market Cap:* $${pair.marketCap ? pair.marketCap.toLocaleString('en-US') : 'N/A'}\n`;
          tokenInfoText += `🔄 *Volumen 24h:* $${pair.volume?.h24 ? pair.volume.h24.toLocaleString('en-US') : 'N/A'}\n`;
          tokenInfoText += `💧 *Liquidez:* $${pair.liquidity?.usd ? pair.liquidity.usd.toLocaleString('en-US') : 'N/A'}\n`;
          
          if (pair.info && pair.info.imageUrl) {
            imageUrl = pair.info.imageUrl;
          }
        } else {
          tokenInfoText += `⚠️ Token no encontrado en DexScreener.\n`;
        }
        
        try {
           const pubkey = new PublicKey(address);
           const supplyInfo = await rpc.getTokenSupply(pubkey);
           tokenInfoText += `📈 *Supply Total:* ${supplyInfo.value.uiAmountString}\n`;
        } catch(e) {}
      } catch (err) {
        tokenInfoText += `⚠️ No se pudo obtener información en este momento.\n`;
      }

      // Update last run immediately to avoid race conditions
      await Project.updateOne({ _id: project._id }, { lastMonitorRun: new Date() });

      if (imageUrl) {
        await bot.telegram.sendPhoto(LOG_GROUP_ID, imageUrl, { caption: tokenInfoText, parse_mode: 'Markdown' }).catch(console.error);
      } else {
        await bot.telegram.sendMessage(LOG_GROUP_ID, tokenInfoText, { parse_mode: 'Markdown' }).catch(console.error);
      }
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
