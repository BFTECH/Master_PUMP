import Token from '../../models/Token';
import { Markup } from 'telegraf';

export async function renderSafeEarlyMenu(page: number) {
  const pageSize = 5;
  const skip = page * pageSize;
  
  const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
  const query = {
    firstSeenAt: { $gte: fifteenMinutesAgo },
    riskScore: { $lt: 30 },
    alphaScore: { $gt: 50 }
  };

  const tokens = await Token.find(query)
    .sort({ alphaScore: -1 })
    .skip(skip)
    .limit(pageSize);

  const total = await Token.countDocuments(query);

  const buttons = tokens.map(t => {
    const ageMs = Date.now() - t.firstSeenAt.getTime();
    const ageMin = Math.floor(ageMs / 60000);
    const ageSec = Math.floor((ageMs % 60000) / 1000);
    return [
      Markup.button.callback(
        `$${t.symbol.toUpperCase()} | Age: ${ageMin}m ${ageSec}s | Score: ${t.alphaScore}`,
        `token:${t.mint}`
      )
    ];
  });

  const navRow = [];
  if (page > 0) {
    navRow.push(Markup.button.callback('⬅️ Anterior', `menu:safe_early:${page - 1}`));
  }
  if (skip + pageSize < total) {
    navRow.push(Markup.button.callback('Siguiente ➡️', `menu:safe_early:${page + 1}`));
  }
  if (navRow.length > 0) {
    buttons.push(navRow);
  }
  buttons.push([Markup.button.callback('🏠 Menú Principal', 'menu:main')]);

  return {
    text: `🛡️ <b>SAFE EARLY TOKENS</b>\n\nTokens recién creados (&lt; 15 min de edad) con bajo nivel de riesgo (Risk Score &lt; 30) y señales positivas (Alpha Score &gt; 50).\n\nTotal detectados: ${total}`,
    keyboard: Markup.inlineKeyboard(buttons)
  };
}
