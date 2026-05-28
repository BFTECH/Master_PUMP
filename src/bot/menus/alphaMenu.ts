import Token from '../../models/Token';
import { Markup } from 'telegraf';

export async function renderAlphaMenu(page: number) {
  const pageSize = 5;
  const skip = page * pageSize;
  
  const tokens = await Token.find({ alphaScore: { $gte: 70 } })
    .sort({ firstSeenAt: -1 })
    .skip(skip)
    .limit(pageSize);

  const total = await Token.countDocuments({ alphaScore: { $gte: 70 } });
  
  const buttons = tokens.map(t => [
    Markup.button.callback(
      `$${t.symbol.toUpperCase()} | Score: ${t.alphaScore} | Risk: ${t.riskScore}%`,
      `token:${t.mint}`
    )
  ]);

  const navRow = [];
  if (page > 0) {
    navRow.push(Markup.button.callback('⬅️ Anterior', `menu:alpha:${page - 1}`));
  }
  if (skip + pageSize < total) {
    navRow.push(Markup.button.callback('Siguiente ➡️', `menu:alpha:${page + 1}`));
  }
  if (navRow.length > 0) {
    buttons.push(navRow);
  }
  buttons.push([Markup.button.callback('🏠 Menú Principal', 'menu:main')]);

  return {
    text: `🚀 <b>NEW ALPHA TOKENS</b>\n\nListando tokens con Alpha Score ≥ 70 ordenados por los más recientes.\n\nTotal detectados: ${total}`,
    keyboard: Markup.inlineKeyboard(buttons)
  };
}
