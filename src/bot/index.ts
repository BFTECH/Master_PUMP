import { Telegraf, Markup, Context } from 'telegraf';
import dotenv from 'dotenv';
import { connectDB } from '../utils/db';
import Project from '../models/Project';
import Wallet from '../models/Wallet';

dotenv.config();

const bot = new Telegraf(process.env.TELEGRAM_TOKEN || '');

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
// ─────────────────────────────────────────────────────────────────────────────

// Conectar a la DB
connectDB();

const mainMenu = Markup.keyboard([
  ['📂 Crear wallets', '💰 Fondear'],
  ['🚀 Inyectar microtráfico', '🚨 Emergency Sell'],
  ['🔑 Set Master PK', '🏷️ Set Token Address'],
]).resize();

bot.start((ctx) => {
  ctx.reply(`🤖 Bienvenido al Panel de Control de Master Pump Bot\n👤 Admin: ${ctx.from?.first_name}`, mainMenu);
});

// Handlers básicos para los botones
bot.hears('📂 Crear wallets', (ctx) => ctx.reply('Generando nuevas wallets... (Función en desarrollo)'));
bot.hears('💰 Fondear', (ctx) => ctx.reply('Iniciando proceso de fondeo... (Función en desarrollo)'));
bot.hears('🚀 Inyectar microtráfico', (ctx) => ctx.reply('Activando modo microtráfico... (Función en desarrollo)'));
bot.hears('🚨 Emergency Sell', (ctx) => ctx.reply('⚠️ ALERTA: Iniciando venta de emergencia en todas las wallets...'));

// Handler para Set Master PK
bot.hears('🔑 Set Master PK', (ctx) => {
  ctx.reply('🔑 Por favor, envía la Private Key de la Master Wallet:');
});

// Handler para Set Token Address
bot.hears('🏷️ Set Token Address', (ctx) => {
  ctx.reply('🏷️ Por favor, envía la dirección del Token (Mint Address):');
});

// Captura de mensajes para guardar datos
bot.on('message', async (ctx) => {
  if ('text' in ctx.message) {
    const text = ctx.message.text;

    // Detectar si es una Private Key (64+ chars sin espacios)
    if (text.length >= 64 && !text.includes(' ')) {
      try {
        await Wallet.findOneAndUpdate(
          { type: 'master' },
          { privateKey: text, address: 'Master' },
          { upsert: true, new: true }
        );
        ctx.reply('✅ Master Private Key guardada de forma segura en la base de datos.');
      } catch (error) {
        ctx.reply('❌ Error al guardar la Private Key.');
      }
    // Detectar si es una Token Address (32-44 chars Base58)
    } else if (text.length >= 32 && text.length <= 44 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(text)) {
      try {
        await Project.findOneAndUpdate(
          {},
          { tokenAddress: text },
          { upsert: true, new: true }
        );
        ctx.reply(`✅ Token Address actualizada: \`${text}\``, { parse_mode: 'Markdown' });
      } catch (error) {
        ctx.reply('❌ Error al actualizar el Token Address.');
      }
    }
  }
});

bot.launch().then(() => {
  console.log('🚀 Bot de Telegram operativo');
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
