import Token from '../../models/Token';
import { Markup } from 'telegraf';

export async function renderHighRiskMenu(page: number) {
  const pageSize = 5;
  const skip = page * pageSize;
  
  const query = { riskScore: { $gt: 70 } };

  const tokens = await Token.find(query)
    .sort({ riskScore: -1 })
    .skip(skip)
    .limit(pageSize);

  const total = await Token.countDocuments(query);

  const buttons = tokens.map(t => [
    Markup.button.callback(
      `$${t.symbol.toUpperCase()} | Risk: ${t.riskScore}% | Creator balance: >10%`,
      `token:${t.mint}`
    )
  ]);

  const navRow = [];
  if (page > 0) {
    navRow.push(Markup.button.callback('⬅️ Anterior', `menu:high_risk:${page - 1}`));
  }
  if (skip + pageSize < total) {
    navRow.push(Markup.button.callback('Siguiente ➡️', `menu:high_risk:${page + 1}`));
  }
  if (navRow.length > 0) {
    buttons.push(navRow);
  }
  buttons.push([Markup.button.callback('🏠 Menú Principal', 'menu:main')]);

  return {
    text: `☠️ <b>HIGH RISK TOKENS (AVOID)</b>\n\nListando tokens con un nivel de riesgo crítico (Risk Score &gt; 70). Altamente recomendada su evasión.\n\nTotal detectados: ${total}`,
    keyboard: Markup.inlineKeyboard(buttons)
  };
}
