import Token from '../../models/Token';
import { Markup } from 'telegraf';

/**
 * Top Movers: replaces both Momentum and Trending menus.
 * Two sub-views toggled by the `mode` parameter:
 *   - 'velocity' → tokens sorted by buy velocity (was Momentum)
 *   - 'growth'   → tokens sorted by marketcap growth % (was Trending)
 */
export async function renderTopMoversMenu(
  page: number,
  mode: 'velocity' | 'growth' = 'velocity',
  perf?: { mongoQueryTime?: number; formattingTime?: number }
) {
  const pageSize = 5;
  const skip = page * pageSize;

  let tokens: any[];
  let total: number;
  let modeLabel: string;

  const startQueries = Date.now();
  if (mode === 'velocity') {
    // ── Buy-Velocity view (was Momentum) ──────────────────────────────────
    modeLabel = '🔥 Velocidad de Compra';
    const query = { buyVelocity: { $gt: 0 } };
    [tokens, total] = await Promise.all([
      Token.find(query).sort({ buyVelocity: -1, momentum: -1 }).skip(skip).limit(pageSize),
      Token.countDocuments(query),
    ]);
  } else {
    // ── Market-Cap Growth view (was Trending) ──────────────────────────────
    modeLabel = '📈 Crecimiento de MCAP';
    const activeTokens = await Token.find({
      status: { $in: ['new', 'watching'] },
      marketcap: { $gt: 0 },
    }).sort({ marketcap: -1 }).limit(100);

    const withGrowth = activeTokens
      .map(t => {
        const baseMcap = t.metrics && t.metrics.length > 0 ? t.metrics[0].marketcap : 4000;
        const growth = baseMcap > 0 ? ((t.marketcap - baseMcap) / baseMcap) * 100 : 0;
        return { token: t, growth };
      })
      .sort((a, b) => b.growth - a.growth);

    total = withGrowth.length;
    tokens = withGrowth.slice(skip, skip + pageSize).map(item => ({
      ...item.token.toObject(),
      _growth: item.growth,
    }));
  }
  if (perf) perf.mongoQueryTime = Date.now() - startQueries;

  const startFormatting = Date.now();
  // ── Build button rows ──────────────────────────────────────────────────────
  const buttons = tokens.map(t => {
    let label: string;
    if (mode === 'velocity') {
      const accel = (t.momentum ?? 0) > 0 ? `+${t.momentum}` : `${t.momentum ?? 0}`;
      label = `$${t.symbol.toUpperCase()} | Vel: +${t.buyVelocity ?? 0}/60s | Accel: ${accel}`;
    } else {
      const growth = t._growth ?? 0;
      const sign = growth >= 0 ? '+' : '';
      label = `$${t.symbol.toUpperCase()} | MCAP: $${((t.marketcap ?? 0) / 1000).toFixed(1)}k | ${sign}${growth.toFixed(0)}%`;
    }
    return [Markup.button.callback(label, `token:${t.mint}`)];
  });

  if (buttons.length === 0) {
    buttons.push([Markup.button.callback('⚠️ Sin datos aún', 'noop')]);
  }

  // ── Navigation ─────────────────────────────────────────────────────────────
  const navRow: ReturnType<typeof Markup.button.callback>[] = [];
  if (page > 0) navRow.push(Markup.button.callback('⬅️ Anterior', `menu:top_movers:${page - 1}:${mode}`));
  if (skip + pageSize < total) navRow.push(Markup.button.callback('Siguiente ➡️', `menu:top_movers:${page + 1}:${mode}`));
  if (navRow.length > 0) buttons.push(navRow);

  // ── Toggle mode ────────────────────────────────────────────────────────────
  const toggleMode = mode === 'velocity' ? 'growth' : 'velocity';
  const toggleLabel = mode === 'velocity' ? '📈 Ver por Crecimiento MCAP' : '🔥 Ver por Velocidad';
  buttons.push([Markup.button.callback(toggleLabel, `menu:top_movers:0:${toggleMode}`)]);
  buttons.push([Markup.button.callback('🏠 Menú Principal', 'menu:main')]);

  const headerEmoji = mode === 'velocity' ? '🔥' : '📈';
  const text =
    `${headerEmoji} <b>TOP MOVERS — ${modeLabel.toUpperCase()}</b>\n\n` +
    `Listando los tokens con mayor actividad en este momento.\n` +
    `Total: ${total}`;

  if (perf) perf.formattingTime = Date.now() - startFormatting;

  return {
    text,
    keyboard: Markup.inlineKeyboard(buttons),
  };
}
