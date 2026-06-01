import Token from '../../models/Token';
import { getSystemConfig } from '../../models/SystemConfig';
import { Markup } from 'telegraf';

export async function renderWatchlistMenu(page: number) {
  const pageSize = 5;
  const skip = page * pageSize;
  
  const sysConfig = await getSystemConfig();
  const watchlist = sysConfig.watchlistTokens || [];

  if (watchlist.length === 0) {
    return {
      text: `👀 <b>TOKEN WATCHLIST</b>\n\nTu watchlist de tokens está vacía. Puedes agregar tokens introduciendo su mint o tocando el botón "+ Seguir" en la ficha del token.`,
      keyboard: Markup.inlineKeyboard([[Markup.button.callback('🏠 Menú Principal', 'menu:main')]])
    };
  }

  const tokens = await Token.find({ mint: { $in: watchlist } })
    .sort({ alphaScore: -1 })
    .skip(skip)
    .limit(pageSize);

  const total = watchlist.length;

  const buttons = tokens.map(t => {
    const baseMcap = t.metrics && t.metrics.length > 0 ? t.metrics[0].marketcap : t.marketcap;
    const growth = baseMcap > 0 ? ((t.marketcap - baseMcap) / baseMcap) * 100 : 0;
    const sign = growth >= 0 ? '+' : '';
    const growthStr = `${sign}${growth.toFixed(0)}% MCAP`;

    const ageMs = Date.now() - t.firstSeenAt.getTime();
    const ageMin = Math.floor(ageMs / 60000);
    const ageStr = ageMin > 0 ? `${ageMin}m` : 'new';

    const label = `$${t.symbol.toUpperCase()} | Score: ${t.alphaScore} | ${growthStr} | ${ageStr}`;
    return [Markup.button.callback(label, `token:${t.mint}`)];
  });

  const navRow = [];
  if (page > 0) {
    navRow.push(Markup.button.callback('⬅️ Anterior', `menu:watchlist:${page - 1}`));
  }
  if (skip + pageSize < total) {
    navRow.push(Markup.button.callback('Siguiente ➡️', `menu:watchlist:${page + 1}`));
  }
  if (navRow.length > 0) {
    buttons.push(navRow);
  }
  buttons.push([
    Markup.button.callback('➕ Agregar por Mint', 'watchlist:add_prompt'),
    Markup.button.callback('🏠 Menú Principal', 'menu:main')
  ]);

  return {
    text: `👀 <b>TOKEN WATCHLIST</b>\n\nListando tokens añadidos a tu seguimiento manual.\n\nTotal seguidos: ${total}`,
    keyboard: Markup.inlineKeyboard(buttons)
  };
}
