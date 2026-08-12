import { Context, Markup, Telegraf } from 'telegraf';
import { fomoWatchlistService } from '../../engines/fomo/FomoWatchlistService';
import { signalSourceModeService } from '../../engines/fomo/SignalSourceModeService';
import FomoWatchlist from '../../models/FomoWatchlist';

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
      [Markup.button.callback('⬅️ Volver', 'fomo_back')],
    ]),
  };
}

// ─── Register all FOMO handlers ────────────────────────────────────────────
export function registerFomoWatchlistHandlers(bot: Telegraf): void {

  // ── SIGNAL SOURCE DIRECT BUTTON ───────────────────────────────
  bot.hears('⚙️ SIGNAL SOURCE', async (ctx) => {
    await ctx.reply('Abriendo menú...');
    const mode = await signalSourceModeService.getMode();
    const modeLabel = mode === 'fomo_only' ? '🔥 FOMO VERIFIED ONLY' :
      mode === 'single_elite' ? '🟢 SINGLE ELITE' : '🌐 ALL SOURCES';
    const fomoChecked = mode === 'fomo_only' ? '✅ ' : '';
    const allChecked = mode === 'all_sources' ? '✅ ' : '';
    const singleChecked = mode === 'single_elite' ? '✅ ' : '';
    await ctx.reply(
      '⚙️ *SIGNAL SOURCE*\n\n' +
      'Modo actual:\n\n' +
      modeLabel + '\n\n' +
      'Selecciona el modo:',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback(singleChecked + '🟢 SINGLE ELITE', 'fomo_set_mode:single_elite')],
          [Markup.button.callback(fomoChecked + '🔥 FOMO ONLY', 'fomo_set_mode:fomo_only')],
          [Markup.button.callback(allChecked + '🌐 ALL SOURCES', 'fomo_set_mode:all_sources')],
          [Markup.button.callback('⬅️ Volver', 'fomo_refresh')],
        ]),
      }
    );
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

  // ── BACK ────────────────────────────────────────────────────────────────
  bot.action('fomo_back', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.deleteMessage().catch(() => {});
    await ctx.reply('📋 Menú principal:', Markup.keyboard([
      ['🩺 Salud RPC Detallada', '🔥 FOMO WATCHLIST', '⚙️ SIGNAL SOURCE'],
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
    const mode = await signalSourceModeService.getMode();
    const modeLabel = mode === 'fomo_only' ? '🔥 FOMO VERIFIED ONLY' :
      mode === 'single_elite' ? '🟢 SINGLE ELITE' : '🌐 ALL SOURCES';
    const fomoChecked = mode === 'fomo_only' ? '✅ ' : '';
    const allChecked = mode === 'all_sources' ? '✅ ' : '';
    const singleChecked = mode === 'single_elite' ? '✅ ' : '';

    await ctx.reply(
      '⚙️ *SIGNAL SOURCE*\n\n' +
      'Modo actual:\n\n' +
      modeLabel + '\n\n' +
      'Selecciona el modo:',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [Markup.button.callback(singleChecked + '🟢 SINGLE ELITE', 'fomo_set_mode:single_elite')],
          [Markup.button.callback(fomoChecked + '🔥 FOMO ONLY', 'fomo_set_mode:fomo_only')],
          [Markup.button.callback(allChecked + '🌐 ALL SOURCES', 'fomo_set_mode:all_sources')],
          [Markup.button.callback('⬅️ Volver', 'fomo_refresh')],
        ]),
      }
    );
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
