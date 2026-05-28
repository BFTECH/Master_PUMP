import Token from '../../models/Token';
import { Markup } from 'telegraf';

export async function renderMomentumMenu(page: number) {
  const pageSize = 5;
  const skip = page * pageSize;
  
  // Filter for tokens with recent buy activity
  const query = { buyVelocity: { $gt: 0 } };
  
  const tokens = await Token.find(query)
    .sort({ momentum: -1, buyVelocity: -1 })
    .skip(skip)
    .limit(pageSize);

  const total = await Token.countDocuments(query);
  
  const buttons = tokens.map(t => [
    Markup.button.callback(
      `$${t.symbol.toUpperCase()} | Vel: +${t.buyVelocity}/60s | Accel: ${t.momentum > 0 ? '+' : ''}${t.momentum}`,
      `token:${t.mint}`
    )
  ]);

  const navRow = [];
  if (page > 0) {
    navRow.push(Markup.button.callback('⬅️ Anterior', `menu:momentum:${page - 1}`));
  }
  if (skip + pageSize < total) {
    navRow.push(Markup.button.callback('Siguiente ➡️', `menu:momentum:${page + 1}`));
  }
  if (navRow.length > 0) {
    buttons.push(navRow);
  }
  buttons.push([Markup.button.callback('🏠 Menú Principal', 'menu:main')]);

  return {
    text: `🔥 <b>HIGH MOMENTUM TOKENS</b>\n\nListando tokens con transacciones activas ordenados por aceleración de compras.\n\nTotal tokens activos: ${total}`,
    keyboard: Markup.inlineKeyboard(buttons)
  };
}
