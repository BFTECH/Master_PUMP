import { Markup } from 'telegraf';

export const getMainMenuKeyboard = () => {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('🚀 New Alpha', 'menu:alpha:0'),
      Markup.button.callback('🔥 Momentum', 'menu:momentum:0')
    ],
    [
      Markup.button.callback('🧠 Smart Money', 'menu:smart_money:0'),
      Markup.button.callback('🛡️ Safe Early', 'menu:safe_early:0')
    ],
    [
      Markup.button.callback('☠️ High Risk', 'menu:high_risk:0'),
      Markup.button.callback('📈 Trending', 'menu:trending:0')
    ],
    [
      Markup.button.callback('👀 Watchlist', 'menu:watchlist:0'),
      Markup.button.callback('🩺 Sistema', 'menu:system')
    ]
  ]);
};
