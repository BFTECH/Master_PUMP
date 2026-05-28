import Token from '../../models/Token';
import { Markup } from 'telegraf';

export async function renderTrendingMenu(page: number) {
  const pageSize = 5;
  const skip = page * pageSize;
  
  // Get active tokens
  const activeTokens = await Token.find({
    status: { $in: ['new', 'watching'] },
    marketcap: { $gt: 0 }
  })
  .sort({ marketcap: -1 })
  .limit(50);

  // Calculate growth relative to oldest metric snapshot in memory
  const items = activeTokens.map(t => {
    const baseMcap = t.metrics && t.metrics.length > 0 ? t.metrics[0].marketcap : 4000;
    const growth = baseMcap > 0 ? (t.marketcap - baseMcap) / baseMcap : 0;
    return { token: t, growth: growth * 100 };
  })
  .sort((a, b) => b.growth - a.growth);

  const total = items.length;
  const paginated = items.slice(skip, skip + pageSize);

  const buttons = paginated.map(item => [
    Markup.button.callback(
      `$${item.token.symbol.toUpperCase()} | MCAP: $${(item.token.marketcap / 1000).toFixed(1)}k | Growth: +${item.growth.toFixed(0)}%`,
      `token:${item.token.mint}`
    )
  ]);

  const navRow = [];
  if (page > 0) {
    navRow.push(Markup.button.callback('⬅️ Anterior', `menu:trending:${page - 1}`));
  }
  if (skip + pageSize < total) {
    navRow.push(Markup.button.callback('Siguiente ➡️', `menu:trending:${page + 1}`));
  }
  if (navRow.length > 0) {
    buttons.push(navRow);
  }
  buttons.push([Markup.button.callback('🏠 Menú Principal', 'menu:main')]);

  return {
    text: `📈 <b>TRENDING TOKENS (GROWTH)</b>\n\nListando tokens con mayor crecimiento porcentual de capitalización de mercado en la ventana de monitoreo.\n\nTotal tokens listados: ${total}`,
    keyboard: Markup.inlineKeyboard(buttons)
  };
}
