import Token from '../../models/Token';
import Trade from '../../models/Trade';
import SmartWallet from '../../models/SmartWallet';
import { Markup } from 'telegraf';

export async function renderSmartMoneyMenu(page: number) {
  const pageSize = 5;
  const skip = page * pageSize;
  
  // 1. Get smart money wallets with high entry score (> 80)
  const totalConfigured = await SmartWallet.countDocuments();
  const smartWallets = await SmartWallet.find({ entryScore: { $gt: 80 } });
  const smartAddresses = smartWallets.map(w => w.wallet);

  if (totalConfigured === 0) {
    return {
      text: `🧠 <b>SMART MONEY ACTIVITY</b>\n\n⚠️ <b>No hay wallets configuradas en el sistema.</b>\nPor favor, añade direcciones de wallets para comenzar el rastreo de transacciones y perfilamiento.`,
      keyboard: Markup.inlineKeyboard([[Markup.button.callback('🏠 Menú Principal', 'menu:main')]])
    };
  }

  if (smartAddresses.length === 0) {
    return {
      text: `🧠 <b>SMART MONEY ACTIVITY</b>\n\nℹ️ Se tienen <b>${totalConfigured}</b> wallets registradas en el sistema, pero <b>ninguna</b> cuenta con perfilamiento de Smart Money calificado (Entry Score > 80) todavía.`,
      keyboard: Markup.inlineKeyboard([[Markup.button.callback('🏠 Menú Principal', 'menu:main')]])
    };
  }

  // 2. Find buys by these wallets in the last 2 hours
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const recentTrades = await Trade.find({
    wallet: { $in: smartAddresses },
    side: 'buy',
    timestamp: { $gte: twoHoursAgo }
  });

  const mints = Array.from(new Set(recentTrades.map(t => t.mint)));

  if (mints.length === 0) {
    return {
      text: `🧠 <b>SMART MONEY ACTIVITY</b>\n\nℹ️ Se tienen <b>${smartAddresses.length}</b> wallets Smart Money calificadas (Entry Score > 80) activas, pero <b>ninguna</b> ha realizado compras en las últimas 2 horas.`,
      keyboard: Markup.inlineKeyboard([[Markup.button.callback('🏠 Menú Principal', 'menu:main')]])
    };
  }

  // 3. Get the corresponding tokens
  const tokens = await Token.find({ mint: { $in: mints } })
    .sort({ alphaScore: -1 })
    .skip(skip)
    .limit(pageSize);

  const total = await Token.countDocuments({ mint: { $in: mints } });

  const buttons = tokens.map(t => {
    // Count how many smart wallets bought this specific token
    const buyersCount = new Set(recentTrades.filter(tr => tr.mint === t.mint).map(tr => tr.wallet)).size;
    return [
      Markup.button.callback(
        `$${t.symbol.toUpperCase()} | Buyers: ${buyersCount} | Score: ${t.alphaScore}`,
        `token:${t.mint}`
      )
    ];
  });

  const navRow = [];
  if (page > 0) {
    navRow.push(Markup.button.callback('⬅️ Anterior', `menu:smart_money:${page - 1}`));
  }
  if (skip + pageSize < total) {
    navRow.push(Markup.button.callback('Siguiente ➡️', `menu:smart_money:${page + 1}`));
  }
  if (navRow.length > 0) {
    buttons.push(navRow);
  }
  buttons.push([Markup.button.callback('🏠 Menú Principal', 'menu:main')]);

  return {
    text: `🧠 <b>SMART MONEY ENTRY</b>\n\nTokens comprados en las últimas 2 horas por wallets categorizadas como Smart Money (Entry Score > 80).\n\nTotal tokens detectados: ${total}`,
    keyboard: Markup.inlineKeyboard(buttons)
  };
}
