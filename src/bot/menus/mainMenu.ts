import { Markup } from 'telegraf';

export const getMainMenuKeyboard = () => {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('🚀 New Alpha', 'menu:alpha:0'),
      Markup.button.callback('🔥 Top Movers', 'menu:top_movers:0:velocity')
    ],
    [
      Markup.button.callback('🧠 Smart Money', 'menu:smart_money:0'),
      Markup.button.callback('🛡️ Safe Early', 'menu:safe_early:0')
    ],
    [
      Markup.button.callback('👀 Watchlist', 'menu:watchlist:0'),
      Markup.button.callback('📊 Rendimiento', 'menu:rendimiento')
    ],
    [
      Markup.button.callback('🩺 Sistema', 'menu:system'),
      Markup.button.callback('❓ Ayuda', 'menu:help')
    ]
  ]);
};
