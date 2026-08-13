import { Context, Markup, Telegraf } from 'telegraf';
import { fomoWatchlistService } from '../../engines/fomo/FomoWatchlistService';
import { signalSourceModeService } from '../../engines/fomo/SignalSourceModeService';
import FomoWatchlist from '../../models/FomoWatchlist';
import { config } from '../../shared/config';
import { getSystemConfig } from '../../models/SystemConfig';

const BT = '\`';

type UserMode = 'idle' | 'adding_fomo' | 'searching_fomo' | 'adding_top_trader';

interface UserState {
  mode: UserMode;
  listPage: number;
  deleteTargetId?: string;
}

const userStates = new Map<number, UserState>();

function getState(userId: number): UserState {
  if (!userStates.has(userId)) {
    userStates.set(userId, { mode: 'idle', listPage: 1 });
  }
  return userStates.get(userId)!;
}

function formatEntry(entry: any, index: number): string {
  const statusEmoji = entry.identityStatus === 'resolved' ? '🟢' :
    entry.identityStatus === 'unresolved' ? '🟡' :
    entry.identityStatus === 'disabled' ? '🔴' : '⚪';

  const label = entry.label ? ' (' + entry.label + ')' : '';
  const handleStr = entry.handle ? BT + '@' + entry.handle + BT : '—';
  const walletStr = entry.wallet ? BT + entry.wallet.substring(0, 6) + '...' + entry.wallet.slice(-4) + BT : '—';
  const enabledStr = entry.enabled ? '✅' : '❌';

  return index + '. ' + statusEmoji + ' ' + enabledStr + ' ' + handleStr + label + '\n' +
    '   Wallet: ' + walletStr + '\n' +
    '   Status: ' + entry.identityStatus.toUpperCase() +
    (entry.lastVerifiedAt ? ' | Verified: ' + new Date(entry.lastVerifiedAt).toLocaleDateString() : '');
}

async function buildFomoMainMenu(): Promise<{ text: string; keyboard: any }> {
  const stats = await fomoWatchlistService.getStats();

  const text =
    '🔥 *FOMO WATCHLIST*\n' +
    '━━━━━━━━━━━━━━━━━━━━━\n\n' +
    '📊 *Estadísticas*\n' +
    '  Total: ' + stats.total + '\n' +
    '  🟢 Active: ' + stats.active + '\n' +
    '  🟡 Unresolved: ' + stats.unresolved + '\n' +
    '  🔴 Disabled: ' + stats.disabled + '\n' +
    '  💰 Wallets: ' + stats.wallets + '\n' +
    '  👤 Handles: ' + stats.handles + '\n\n' +
    'Selecciona una opción:';

  return {
    text,
    keyboard: Markup.inlineKeyboard([
      [Markup.button.callback('➕ Añadir FOMO', 'fomo_add')],
      [Markup.button.callback('📋 Ver watchlist', 'fomo_list'), Markup.button.callback('🔍 Buscar', 'fomo_search')],
      [Markup.button.callback('🗑 Eliminar / Desactivar', 'fomo_delete_menu')],
      [Markup.button.callback('⚙️ TOP TRADERS (SIGNAL SOURCE)', 'fomo_signal_source')],
      [Markup.button.callback('🔄 Actualizar stats', 'fomo_refresh')],
      [Markup.button.callback('🏠 Menú principal', 'fomo_main_menu')],
    ]),
  };
}

async function buildTopTradersMenu(): Promise<{ text: string; keyboard: any }> {
  const topTraders = await signalSourceModeService.getTopTraders();

  let text = '⚙️ *TOP TRADERS (SIGNAL SOURCE)*\n\n';
  text += 'Lista de Top Traders (Máx 3). Si un token es comprado por uno de ellos, se clasifica como FOMO_TOP_TRADER.\n\n';

  if (topTraders.length === 0) {
    text += '⚠️ No hay Top Traders configurados.\n';
  } else {
    topTraders.forEach((t, i) => {
      text += (i + 1) + '. ' + BT + '@' + t + BT + '\n';
    });
  }

  const buttons: any[][] = [];
  
  if (topTraders.length < 3) {
    buttons.push([Markup.button.callback('➕ Añadir Top Trader', 'fomo_tt_add')]);
  }
  
  if (topTraders.length > 0) {
    buttons.push([Markup.button.callback('🗑 Limpiar Top Traders', 'fomo_tt_clear')]);
  }

  buttons.push([Markup.button.callback('⬅️ Volver', 'fomo_refresh'), Markup.button.callback('🏠 Menú principal', 'fomo_main_menu')]);

  return {
    text,
    keyboard: Markup.inlineKeyboard(buttons),
  };
}

async function notifySourceChange(bot: Telegraf, action: string, traders: string[], username: string): Promise<void> {
  try {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;
    if (!channelId) return;

    const tradersStr = traders.length > 0 ? traders.map(t => '@' + t).join(', ') : 'Ninguno';

    const text =
      '⚙️ <b>TOP TRADERS ACTUALIZADOS</b>\n\n' +
      'Acción: ' + action + '\n' +
      'Lista actual: ' + tradersStr + '\n\n' +
      '👤 Por: @' + username + '\n' +
      '🕐 ' + new Date().toISOString().substring(11, 16) + ' UTC';

    await bot.telegram.sendMessage(channelId, text, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  } catch (err: any) {
    console.error('[FOMO_WATCHLIST] Failed to notify source change:', err.message);
  }
}

export function registerFomoWatchlistHandlers(bot: Telegraf): void {

  bot.hears('⚙️ SIGNAL SOURCE', async (ctx) => {
    await ctx.reply('Abriendo menú...');
    const { text, keyboard } = await buildTopTradersMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  bot.hears('🔥 FOMO WATCHLIST', async (ctx) => {
    const userId = ctx.from!.id;
    getState(userId).mode = 'idle';

    const { text, keyboard } = await buildFomoMainMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  bot.action('fomo_refresh', async (ctx) => {
    await ctx.answerCbQuery('🔄 Actualizando…');
    const { text, keyboard } = await buildFomoMainMenu();
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } catch { /* unchanged */ }
  });

  bot.action('fomo_main_menu', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply('📋 Menú principal:', Markup.keyboard([
      ['🩺 Salud RPC Detallada'],
      ['🔥 FOMO WATCHLIST', '⚙️ SIGNAL SOURCE'],
    ]).resize());
  });

  bot.action('fomo_add', async (ctx) => {
    await ctx.answerCbQuery();
    getState(ctx.from!.id).mode = 'adding_fomo';

    await ctx.reply(
      '🔥 *Añadir FOMO Watch*\n\n' +
      'Envía uno de estos datos:\n\n' +
      '1. @handle de FOMO Family\n' +
      '2. Wallet Solana\n\n' +
      '*Ejemplos:*\n' +
      '@trader123\n' +
      BT + '7xKXg...abc' + BT + '\n\n' +
      'Escribe ' + BT + 'cancelar' + BT + ' para volver.',
      { parse_mode: 'Markdown' }
    );
  });

  bot.on('text', async (ctx, next) => {
    const userId = ctx.from!.id;
    const state = getState(userId);
    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : '';

    if (!text) return next();

    if (text.toLowerCase() === 'cancelar') {
      if (state.mode !== 'idle') {
        state.mode = 'idle';
        await ctx.reply('❌ Operación cancelada.');
        const { text: menuText, keyboard } = await buildFomoMainMenu();
        await ctx.reply(menuText, { parse_mode: 'Markdown', ...keyboard });
        return;
      }
      return next();
    }

    if (state.mode === 'adding_fomo') {
      state.mode = 'idle';

      const result = await fomoWatchlistService.smartAdd(text, String(userId));

      if (result.alreadyExists && result.entry) {
        const entry = result.entry;
        await ctx.reply(
          '⚠️ *Este FOMO ya está registrado.*\n\n' +
          formatEntry(entry, 0) + '\n\n' +
          'Source: 🔥 FOMO FAMILY',
          { parse_mode: 'Markdown' }
        );
      } else if (result.success && result.entry) {
        const entry = result.entry;
        const statusEmoji = entry.identityStatus === 'resolved' ? '🟢' : '🟡';
        const walletDisplay = entry.wallet
          ? BT + entry.wallet.substring(0, 6) + '...' + entry.wallet.slice(-4) + BT
          : '—';
        await ctx.reply(
          '✅ *FOMO agregado*\n\n' +
          'Handle: ' + (entry.handle ? BT + '@' + entry.handle + BT : '—') + '\n' +
          'Wallet: ' + walletDisplay + '\n' +
          'Status: ' + statusEmoji + ' ' + entry.identityStatus.toUpperCase() + '\n' +
          'Source: 🔥 FOMO FAMILY',
          { parse_mode: 'Markdown' }
        );
      } else {
        await ctx.reply('❌ *Error:* ' + result.error, { parse_mode: 'Markdown' });
      }

      const { text: menuText, keyboard } = await buildFomoMainMenu();
      await ctx.reply(menuText, { parse_mode: 'Markdown', ...keyboard });
      return;
    }

    if (state.mode === 'searching_fomo') {
      state.mode = 'idle';
      const results = await fomoWatchlistService.search(text);

      if (results.length === 0) {
        await ctx.reply('🔍 *Sin resultados* para ' + BT + text + BT, { parse_mode: 'Markdown' });
      } else {
        let response = '🔍 *Resultados para* ' + BT + text + BT + '\n\n';
        results.forEach((entry, i) => {
          response += formatEntry(entry, i + 1) + '\n\n';
        });

        if (results.length === 1) {
          const entry = results[0];
          const buttons: any[] = [];
          if (entry.enabled) {
            buttons.push([Markup.button.callback('🗑 Desactivar', 'fomo_confirm_delete:' + entry._id)]);
          } else {
            buttons.push([Markup.button.callback('♻️ Reactivar', 'fomo_enable:' + entry._id)]);
          }

          await ctx.reply(response, {
            parse_mode: 'Markdown',
            ...(buttons.length > 0 ? Markup.inlineKeyboard(buttons) : {}),
          });
        } else {
          await ctx.reply(response, { parse_mode: 'Markdown' });
        }
      }

      const { text: menuText, keyboard } = await buildFomoMainMenu();
      await ctx.reply(menuText, { parse_mode: 'Markdown', ...keyboard });
      return;
    }

    if (state.mode === 'adding_top_trader') {
      state.mode = 'idle';
      
      const username = ctx.from?.username || String(userId);
      const newHandle = text.replace(/^@/, '').trim().toLowerCase();
      const currentTraders = await signalSourceModeService.getTopTraders();
      
      const newTraders = [...currentTraders, newHandle];
      const result = await signalSourceModeService.setTopTraders(newTraders, username);
      
      if (result.success) {
         await ctx.reply(`✅ Handle @${newHandle} añadido a Top Traders.`, { parse_mode: 'Markdown' });
         await notifySourceChange(bot, 'Añadido @' + newHandle, newTraders, username);
      } else {
         await ctx.reply(`❌ Error: ${result.error}`, { parse_mode: 'Markdown' });
      }
      
      const { text: menuText, keyboard } = await buildTopTradersMenu();
      await ctx.reply(menuText, { parse_mode: 'Markdown', ...keyboard });
      return;
    }

    return next();
  });

  async function renderList(ctx: any, page: number) {
    const state = getState(ctx.from!.id);
    state.listPage = page;
    const { entries, total } = await fomoWatchlistService.list(page, 5);

    if (entries.length === 0) {
      await ctx.reply(
        '🔥 *FOMO WATCHLIST*\n\nNo hay entradas registradas.\n\nUsa *➕ Añadir FOMO* para empezar.',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    let text = '🔥 *FOMO WATCHLIST* (pág ' + page + ')\n\n';
    entries.forEach((entry, i) => {
      text += formatEntry(entry, i + 1 + (page - 1) * 5) + '\n\n';
    });

    const totalPages = Math.ceil(total / 5);
    const navButtons: any[] = [];
    if (page > 1) {
      navButtons.push(Markup.button.callback('◀️ Anterior', 'fomo_list_prev'));
    }
    if (page < totalPages) {
      navButtons.push(Markup.button.callback('Siguiente ▶️', 'fomo_list_next'));
    }

    const buttons: any[][] = [];
    if (navButtons.length > 0) buttons.push(navButtons);
    buttons.push([Markup.button.callback('🔄 Refrescar', 'fomo_list')]);
    buttons.push([Markup.button.callback('⬅️ Volver al menú', 'fomo_refresh')]);

    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) });
    } catch {
      await ctx.reply(text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) });
    }
  }

  bot.action('fomo_list', async (ctx) => {
    await ctx.answerCbQuery();
    await renderList(ctx, 1);
  });

  bot.action('fomo_list_prev', async (ctx) => {
    await ctx.answerCbQuery();
    const state = getState(ctx.from!.id);
    await renderList(ctx, Math.max(1, state.listPage - 1));
  });

  bot.action('fomo_list_next', async (ctx) => {
    await ctx.answerCbQuery();
    const state = getState(ctx.from!.id);
    const stats = await fomoWatchlistService.getStats();
    const totalPages = Math.ceil(stats.total / 5);
    await renderList(ctx, Math.min(totalPages, state.listPage + 1));
  });

  bot.action('fomo_search', async (ctx) => {
    await ctx.answerCbQuery();
    getState(ctx.from!.id).mode = 'searching_fomo';

    await ctx.reply(
      '🔍 *Buscar FOMO*\n\nEnvía un @handle, wallet, o parte del nombre.\n\nEscribe ' + BT + 'cancelar' + BT + ' para volver.',
      { parse_mode: 'Markdown' }
    );
  });

  bot.action('fomo_delete_menu', async (ctx) => {
    await ctx.answerCbQuery();

    const { entries } = await fomoWatchlistService.list(1, 10);

    if (entries.length === 0) {
      await ctx.reply('No hay entradas para eliminar.', { parse_mode: 'Markdown' });
      return;
    }

    let text = '🗑 *Eliminar / Desactivar FOMO*\n\nSelecciona una entrada:\n\n';
    entries.forEach((entry, i) => {
      const name = entry.handle ? BT + '@' + entry.handle + BT : (entry.wallet ? BT + entry.wallet.substring(0, 12) + '...' + BT : 'unknown');
      const status = entry.enabled ? '🟢' : '🔴';
      text += (i + 1) + '. ' + status + ' ' + name + '\n';
    });

    const buttons: any[][] = entries.map((entry) => {
      const name = entry.handle ? '@' + entry.handle : (entry.wallet ? entry.wallet.substring(0, 10) + '...' : '?');
      const action = entry.enabled ? 'fomo_confirm_delete:' + entry._id : 'fomo_enable:' + entry._id;
      const label = entry.enabled ? '🗑 ' + name : '♻️ ' + name;
      return [Markup.button.callback(label, action)];
    });
    buttons.push([Markup.button.callback('⬅️ Volver', 'fomo_refresh')]);

    await ctx.reply(text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) });
  });

  bot.action(/^fomo_confirm_delete:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const id = ctx.match[1];
    const doc = await FomoWatchlist.findById(id);

    if (!doc) {
      await ctx.reply('❌ Entrada no encontrada.');
      return;
    }

    getState(ctx.from!.id).deleteTargetId = id;

    const name = doc.handle ? BT + '@' + doc.handle + BT : (doc.wallet ? BT + doc.wallet.substring(0, 12) + '...' + BT : '?');
    const walletLine = doc.wallet ? 'Wallet: ' + BT + doc.wallet.substring(0, 6) + '...' + doc.wallet.slice(-4) + BT + '\n' : '';

    await ctx.reply(
      '⚠️ *¿Desactivar este FOMO?*\n\n' + name + '\n' + walletLine + '\nEsto lo marcará como DISABLED (no se borra físicamente).',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('❌ Confirmar desactivación', 'fomo_do_delete:' + id)],
          [Markup.button.callback('⬅️ Cancelar', 'fomo_refresh')],
        ]),
      }
    );
  });

  bot.action(/^fomo_do_delete:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery('✅ Desactivado');
    const id = ctx.match[1];
    const userId = ctx.from!.id;

    const success = await fomoWatchlistService.disable(id, String(userId));

    if (success) {
      await ctx.reply('✅ FOMO desactivado correctamente (conservado en historial).');
    } else {
      await ctx.reply('❌ No se pudo desactivar. Puede que ya no exista.');
    }

    const { text, keyboard } = await buildFomoMainMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  bot.action(/^fomo_enable:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery('♻️ Reactivando…');
    const id = ctx.match[1];
    const userId = ctx.from!.id;

    const success = await fomoWatchlistService.enable(id, String(userId));

    if (success) {
      await ctx.reply('♻️ FOMO reactivado correctamente.');
    } else {
      await ctx.reply('❌ No se pudo reactivar.');
    }

    const { text, keyboard } = await buildFomoMainMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  bot.command('fomo', async (ctx) => {
    const { text, keyboard } = await buildFomoMainMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  bot.action('fomo_signal_source', async (ctx) => {
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildTopTradersMenu();
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } catch {
      await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  });

  bot.action('fomo_tt_add', async (ctx) => {
    await ctx.answerCbQuery();
    getState(ctx.from!.id).mode = 'adding_top_trader';

    await ctx.reply(
      '🌟 *Añadir Top Trader*\n\nEnvía el @handle del trader que quieres seguir como Top Trader.\n\nEscribe ' + BT + 'cancelar' + BT + ' para volver.',
      { parse_mode: 'Markdown' }
    );
  });
  
  bot.action('fomo_tt_clear', async (ctx) => {
    await ctx.answerCbQuery();
    const userId = ctx.from!.id;
    const username = ctx.from?.username || String(userId);
    
    const result = await signalSourceModeService.setTopTraders([], username);
    if (result.success) {
       await ctx.reply('🗑 Top Traders limpiados.', { parse_mode: 'Markdown' });
       await notifySourceChange(bot, 'Limpiar lista completa', [], username);
    } else {
       await ctx.reply('❌ Error: ' + result.error, { parse_mode: 'Markdown' });
    }
    
    const { text, keyboard } = await buildTopTradersMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  console.log('[FOMO_WATCHLIST] Handlers registered');
}
