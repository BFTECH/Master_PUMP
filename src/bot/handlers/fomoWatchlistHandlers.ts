import { Context, Markup, Telegraf } from 'telegraf';
import { fomoWatchlistService } from '../../engines/fomo/FomoWatchlistService';
import { signalSourceModeService } from '../../engines/fomo/SignalSourceModeService';
import FomoWatchlist from '../../models/FomoWatchlist';
import { config } from '../../shared/config';
import { getSystemConfig } from '../../models/SystemConfig';

const BT = '`'; // backtick char for inline code in Telegram messages

// ─── State: track which user is in which input mode ─────────────────────────
type UserMode = 'idle' | 'adding_fomo' | 'searching_fomo';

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

// ─── Helper: format a single entry ─────────────────────────────────────────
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

// ─── Helper: build main FOMO menu ──────────────────────────────────────────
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
      [Markup.button.callback('⚙️ SIGNAL SOURCE', 'fomo_signal_source')],
      [Markup.button.callback('🔄 Actualizar stats', 'fomo_refresh')],
      [Markup.button.callback('🏠 Menú principal', 'fomo_main_menu')],
    ]),
  };
}

// ─── Helper: build SIGNAL SOURCE menu ──────────────────────────────────────
async function buildSignalSourceMenu(): Promise<{ text: string; keyboard: any }> {
  const { mode, handle } = await signalSourceModeService.getState();

  const modeLabel = mode === 'fomo_only' ? '🔥 FOMO VERIFIED ONLY' :
    mode === 'single_elite' ? '🟢 SINGLE ELITE' :
    mode === 'single_handle' ? '👤 SINGLE HANDLE' : '🌐 ALL SOURCES';

  let handleLine = '';
  if (mode === 'single_handle' && handle) {
    handleLine = '👤 Handle: ' + BT + '@' + handle + BT + '\n';
    try {
      const entry = await fomoWatchlistService.findByHandle(handle);
      if (!entry || !entry.enabled || !entry.wallet) {
        handleLine += '⚠️ Handle no disponible/resuelto — se bloquearán las señales.\n';
      }
    } catch { /* ignore lookup errors in menu */ }
  }

  const text =
    '⚙️ *SIGNAL SOURCE*\n\n' +
    'Modo actual:\n\n' +
    modeLabel + '\n' +
    handleLine + '\n' +
    'Selecciona el modo:';

  const fomoChecked = mode === 'fomo_only' ? '✅ ' : '';
  const allChecked = mode === 'all_sources' ? '✅ ' : '';
  const singleChecked = mode === 'single_elite' ? '✅ ' : '';
  const handlesChecked = mode === 'single_handle' ? '✅ ' : '';

  return {
    text,
    keyboard: Markup.inlineKeyboard([
      [Markup.button.callback(handlesChecked + '👤 Handles', 'fomo_handles')],
      [Markup.button.callback(singleChecked + '🟢 SINGLE ELITE', 'fomo_set_mode:single_elite')],
      [Markup.button.callback(fomoChecked + '🔥 FOMO ONLY', 'fomo_set_mode:fomo_only')],
      [Markup.button.callback(allChecked + '🌐 ALL SOURCES', 'fomo_set_mode:all_sources')],
      [Markup.button.callback('⬅️ Volver', 'fomo_refresh'), Markup.button.callback('🏠 Menú principal', 'fomo_main_menu')],
    ]),
  };
}

// ─── Helper: render paginated handle picker ────────────────────────────────
async function renderHandlePicker(ctx: any, page: number) {
  const state = getState(ctx.from!.id);
  state.listPage = page;

  const perPage = 10;
  const { entries, total } = await fomoWatchlistService.listHandles(page, perPage);
  const totalPages = Math.max(1, Math.ceil(total / perPage));

  if (entries.length === 0) {
    // Page out of range after deletions → clamp to last valid page
    if (total > 0 && page > totalPages) {
      return renderHandlePicker(ctx, totalPages);
    }
    await ctx.reply(
      '👤 *HANDLES*\n\n' +
      'No hay handles en la lista de activos todavía.\n\n' +
      'Usa *➕ Añadir FOMO* para agregar uno.',
      { parse_mode: 'Markdown' }
    );
    return;
  }

  const current = await signalSourceModeService.getHandle();

  let text = '👤 *SELECCIONAR HANDLE* (pág ' + page + ')\n\n' +
    'Elige un handle para recibir *solo sus señales*:\n\n';
  entries.forEach((entry, i) => {
    const mark = current === entry.handle ? '✅ ' : '';
    text += mark + (i + 1 + (page - 1) * perPage) + '. ' + BT + '@' + entry.handle + BT + '\n';
  });

  const buttons: any[][] = entries.map((entry) => {
    const mark = current === entry.handle ? '✅ ' : '';
    return [Markup.button.callback(mark + '@' + entry.handle, 'fomo_pick_handle:' + entry._id)];
  });

  const nav: any[] = [];
  if (page > 1) nav.push(Markup.button.callback('◀️ Anterior', 'fomo_handles_page:' + (page - 1)));
  if (page < totalPages) nav.push(Markup.button.callback('Siguiente ▶️', 'fomo_handles_page:' + (page + 1)));
  if (nav.length > 0) buttons.push(nav);

  if (current) {
    buttons.push([Markup.button.callback('❌ Deseleccionar (ALL SOURCES)', 'fomo_clear_handle')]);
  }
  buttons.push([Markup.button.callback('⬅️ Volver', 'fomo_signal_source')]);

  try {
    await ctx.editMessageText(text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) });
  } catch {
    await ctx.reply(text, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) });
  }
}

// ─── Helper: notify the group when the signal source changes ──────────────
async function notifySourceChange(bot: Telegraf, mode: string, handle: string | null, username: string): Promise<void> {
  try {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;
    if (!channelId) return;

    let headline: string;
    if (mode === 'single_handle' && handle) {
      headline = '👤 <b>SINGLE HANDLE</b>: @' + handle;
    } else if (mode === 'single_elite') {
      headline = '🟢 <b>SINGLE ELITE</b>';
    } else if (mode === 'fomo_only') {
      headline = '🔥 <b>FOMO ONLY</b>';
    } else {
      headline = '🌐 <b>ALL SOURCES</b>';
    }

    const text =
      '⚙️ <b>FUENTE DE SEÑALES CAMBIADA</b>\n\n' +
      headline + '\n\n' +
      '👤 Por: @' + username + '\n' +
      '🕐 ' + new Date().toISOString().substring(11, 16) + ' UTC';

    await bot.telegram.sendMessage(channelId, text, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  } catch (err: any) {
    // Best-effort: never break the mode-change flow
    console.error('[FOMO_WATCHLIST] Failed to notify source change:', err.message);
  }
}

// ─── Register all FOMO handlers ────────────────────────────────────────────
export function registerFomoWatchlistHandlers(bot: Telegraf): void {

  // ── SIGNAL SOURCE DIRECT BUTTON ───────────────────────────────
  bot.hears('⚙️ SIGNAL SOURCE', async (ctx) => {
    await ctx.reply('Abriendo menú...');
    const { text, keyboard } = await buildSignalSourceMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });


  // ── MAIN MENU BUTTON ────────────────────────────────────────────────────
  bot.hears('🔥 FOMO WATCHLIST', async (ctx) => {
    const userId = ctx.from!.id;
    getState(userId).mode = 'idle';

    const { text, keyboard } = await buildFomoMainMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  // ── REFRESH ─────────────────────────────────────────────────────────────
  bot.action('fomo_refresh', async (ctx) => {
    await ctx.answerCbQuery('🔄 Actualizando…');
    const { text, keyboard } = await buildFomoMainMenu();
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } catch { /* unchanged */ }
  });

  // ── MAIN MENU (go to principal reply keyboard) ───────────────────────────
  bot.action('fomo_main_menu', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply('📋 Menú principal:', Markup.keyboard([
      ['🩺 Salud RPC Detallada'],
      ['🔥 FOMO WATCHLIST', '⚙️ SIGNAL SOURCE'],
    ]).resize());
  });

  // ── ADD ─────────────────────────────────────────────────────────────────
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

  // ── HANDLE TEXT INPUT (for add/search modes) ────────────────────────────
  bot.on('text', async (ctx, next) => {
    const userId = ctx.from!.id;
    const state = getState(userId);
    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : '';

    if (!text) return next();

    // ── Cancel ────────────────────────────────────────────────────────────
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

    // ── ADD MODE ──────────────────────────────────────────────────────────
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

    // ── SEARCH MODE ───────────────────────────────────────────────────────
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

        // If single result with wallet, add inline actions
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

    return next();
  });

  // ── Helper: render paginated list ───────────────────────────────────────
  async function renderList(ctx: any, page: number) {
    const state = getState(ctx.from!.id);
    state.listPage = page;

    const { entries, total } = await fomoWatchlistService.list(page, 5);

    if (entries.length === 0) {
      await ctx.reply(
        '🔥 *FOMO WATCHLIST*\n\n' +
        'No hay entradas registradas.\n\n' +
        'Usa *➕ Añadir FOMO* para empezar.',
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
      await ctx.editMessageText(text, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard(buttons),
      });
    } catch {
      await ctx.reply(text, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard(buttons),
      });
    }
  }

  // ── LIST ────────────────────────────────────────────────────────────────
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

  // ── SEARCH ──────────────────────────────────────────────────────────────
  bot.action('fomo_search', async (ctx) => {
    await ctx.answerCbQuery();
    getState(ctx.from!.id).mode = 'searching_fomo';

    await ctx.reply(
      '🔍 *Buscar FOMO*\n\n' +
      'Envía un @handle, wallet, o parte del nombre.\n\n' +
      'Escribe ' + BT + 'cancelar' + BT + ' para volver.',
      { parse_mode: 'Markdown' }
    );
  });

  // ── DELETE MENU (show list with delete buttons) ─────────────────────────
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

    await ctx.reply(text, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(buttons),
    });
  });

  // ── CONFIRM DELETE ──────────────────────────────────────────────────────
  bot.action(/^fomo_confirm_delete:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const id = ctx.match[1];
    const doc = await FomoWatchlist.findById(id);

    if (!doc) {
      await ctx.reply('❌ Entrada no encontrada.');
      return;
    }

    // Store the delete target for confirmation
    getState(ctx.from!.id).deleteTargetId = id;

    const name = doc.handle ? BT + '@' + doc.handle + BT : (doc.wallet ? BT + doc.wallet.substring(0, 12) + '...' + BT : '?');
    const walletLine = doc.wallet ? 'Wallet: ' + BT + doc.wallet.substring(0, 6) + '...' + doc.wallet.slice(-4) + BT + '\n' : '';

    await ctx.reply(
      '⚠️ *¿Desactivar este FOMO?*\n\n' +
      name + '\n' +
      walletLine +
      '\nEsto lo marcará como DISABLED (no se borra físicamente).',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('❌ Confirmar desactivación', 'fomo_do_delete:' + id)],
          [Markup.button.callback('⬅️ Cancelar', 'fomo_refresh')],
        ]),
      }
    );
  });

  // ── DO DELETE ───────────────────────────────────────────────────────────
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

  // ── ENABLE ──────────────────────────────────────────────────────────────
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

  // ── FOMO COMMAND ────────────────────────────────────────────────────────
  bot.command('fomo', async (ctx) => {
    const { text, keyboard } = await buildFomoMainMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  // ── ⚙️ SIGNAL SOURCE MODE ───────────────────────────────────────────
  bot.action('fomo_signal_source', async (ctx) => {
    await ctx.answerCbQuery();
    const { text, keyboard } = await buildSignalSourceMenu();
    try {
      await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
    } catch {
      await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    }
  });

  // ── 👤 HANDLE PICKER ────────────────────────────────────────────────
  bot.action('fomo_handles', async (ctx) => {
    await ctx.answerCbQuery();
    await renderHandlePicker(ctx, 1);
  });

  bot.action(/^fomo_handles_page:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    await renderHandlePicker(ctx, parseInt(ctx.match[1], 10));
  });

  bot.action(/^fomo_pick_handle:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const id = ctx.match[1];
    const userId = ctx.from!.id;
    const username = ctx.from?.username || String(userId);

    const entry = await FomoWatchlist.findById(id);
    if (!entry || !entry.handle) {
      await ctx.reply('❌ Handle no encontrado.', { parse_mode: 'Markdown' });
      return;
    }
    if (!entry.enabled) {
      await ctx.reply('❌ Ese handle está desactivado.', { parse_mode: 'Markdown' });
      return;
    }

    const result = await signalSourceModeService.setMode('single_handle', username, entry.handle);
    if (!result.success) {
      await ctx.reply('❌ Error al seleccionar el handle: ' + (result.error || 'unknown'), { parse_mode: 'Markdown' });
      return;
    }

    await notifySourceChange(bot, 'single_handle', entry.handle, username);

    await ctx.reply(
      '👤 *SIGNAL SOURCE: HANDLE*\n\n' +
      'Mode: SINGLE HANDLE\n\n' +
      'Handle: ' + BT + '@' + entry.handle + BT + '\n\n' +
      'Solo se enviarán señales de este handle.\n\n' +
      'Updated by: @' + username + '\n' +
      'Time: ' + new Date().toISOString().substring(11, 16) + ' UTC',
      { parse_mode: 'Markdown' }
    );

    const { text, keyboard } = await buildSignalSourceMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  // ── DESELECT HANDLE (back to ALL SOURCES) ───────────────────────────
  bot.action('fomo_clear_handle', async (ctx) => {
    await ctx.answerCbQuery();
    const userId = ctx.from!.id;
    const username = ctx.from?.username || String(userId);

    const result = await signalSourceModeService.setMode('all_sources', username);
    if (!result.success) {
      await ctx.reply('❌ Error al limpiar la selección: ' + (result.error || 'unknown'), { parse_mode: 'Markdown' });
      return;
    }

    await notifySourceChange(bot, 'all_sources', null, username);

    await ctx.reply(
      '🌐 *SIGNAL SOURCE: ALL SOURCES*\n\n' +
      'Se deseleccionó el handle.\n\n' +
      'Ahora se enviarán señales de todas las fuentes válidas.\n\n' +
      'Updated by: @' + username + '\n' +
      'Time: ' + new Date().toISOString().substring(11, 16) + ' UTC',
      { parse_mode: 'Markdown' }
    );

    const { text, keyboard } = await buildSignalSourceMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  bot.action(/^fomo_set_mode:(.+)$/, async (ctx) => {
    const mode = ctx.match[1] as 'fomo_only' | 'all_sources' | 'single_elite';
    const userId = ctx.from!.id;
    const username = ctx.from?.username || String(userId);

    await ctx.answerCbQuery().catch(() => {});
    const result = await signalSourceModeService.setMode(mode, username);

    if (!result.success) {
      await ctx.reply('❌ Error al cambiar el modo: ' + (result.error || 'unknown'));
      return;
    }

    await notifySourceChange(bot, mode, null, username);

    if (mode === 'fomo_only') {
      await ctx.reply(
        '🔥 *SIGNAL MODE UPDATED*\n\n' +
        'Mode: FOMO VERIFIED ONLY\n\n' +
        'Only wallets verified in FOMO Watchlist\n' +
        'can generate Telegram signals.\n\n' +
        'Updated by: @' + username + '\n' +
        'Time: ' + new Date().toISOString().substring(11, 16) + ' UTC',
        { parse_mode: 'Markdown' }
      );
    } else if (mode === 'single_elite') {
      await ctx.reply(
        '🟢 *SIGNAL MODE UPDATED*\n\n' +
        'Mode: SINGLE ELITE\n\n' +
        'Every BUY from a single ELITE wallet\n' +
        'triggers a 🔥 SMART MONEY ENTRY alert.\n' +
        'No convergence required.\n\n' +
        'Updated by: @' + username + '\n' +
        'Time: ' + new Date().toISOString().substring(11, 16) + ' UTC',
        { parse_mode: 'Markdown' }
      );
    } else {
      await ctx.reply(
        '🌐 *SIGNAL MODE UPDATED*\n\n' +
        'Mode: ALL SOURCES\n\n' +
        'All currently valid signal sources\n' +
        'are enabled.\n\n' +
        'Updated by: @' + username + '\n' +
        'Time: ' + new Date().toISOString().substring(11, 16) + ' UTC',
        { parse_mode: 'Markdown' }
      );
    }

    // Show updated menu
    const { text, keyboard } = await buildFomoMainMenu();
    await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
  });

  console.log('[FOMO_WATCHLIST] Handlers registered');
}
