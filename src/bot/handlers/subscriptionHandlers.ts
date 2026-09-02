import { Context, Markup, Telegraf } from 'telegraf';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';
import { SubscriptionService } from '../../services/subscription/SubscriptionService';
import { PaymentQuoteService } from '../../services/subscription/PaymentQuoteService';
import { PaymentVerificationService } from '../../services/subscription/PaymentVerificationService';
import { InviteService } from '../../services/subscription/InviteService';
import Subscriber from '../../models/Subscriber';

// Almacén en memoria ligero para rastrear usuarios que están enviando una firma de TX (TTL 10 min)
interface TxWaitSession {
  awaitingTx: boolean;
  methodId?: 'USDC' | 'SOL';
  createdAt: number;
}
const userTxSessions = new Map<number, TxWaitSession>();
const SESSION_TTL_MS = 10 * 60 * 1000;

function isAwaitingTx(telegramId: number): boolean {
  const session = userTxSessions.get(telegramId);
  if (!session) return false;
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    userTxSessions.delete(telegramId);
    return false;
  }
  return session.awaitingTx;
}

export async function handlePublicStart(ctx: Context) {
  if (!ctx.from) return;
  const telegramId = ctx.from.id;
  const username = ctx.from.username;
  const firstName = ctx.from.first_name;

  try {
    const subscriber = await SubscriptionService.getOrCreateSubscriber(telegramId, username, firstName);

    // Caso A: Usuario activo o en período de prueba/gracia existente
    if (subscriber.status === 'active' || subscriber.status === 'trial' || subscriber.status === 'grace_period') {
      const statusData = SubscriptionService.formatAccountStatus(subscriber);
      await ctx.reply(statusData.body, {
        parse_mode: 'HTML',
        ...statusData.keyboard,
      });
      return;
    }

    // Caso B: Usuario que ya consumió su prueba y fue expulsado o expiró
    if (subscriber.status === 'kicked' || subscriber.status === 'expired' || subscriber.trialStartedAt) {
      const statusData = SubscriptionService.formatAccountStatus(subscriber);
      await ctx.reply(statusData.body, {
        parse_mode: 'HTML',
        ...statusData.keyboard,
      });
      return;
    }

    // Caso C: Usuario NUEVO — Presentación comercial de bienvenida y trial de 24h
    let inviteUrl = subscriber.lastInviteLink;
    if (!inviteUrl) {
      inviteUrl = (await InviteService.createIndividualInviteLink(ctx.telegram as any, telegramId, 'trial')) || '';
      if (inviteUrl) {
        subscriber.lastInviteLink = inviteUrl;
        await subscriber.save();
      }
    }

    const welcomeText =
      `🚀 <b>Bienvenido a FOMO Radar</b>\n\n` +
      `Acceso privado a señales FOMO y Smart Money en Solana.\n\n` +
      `🎁 <b>Tu prueba gratuita incluye:</b>\n\n` +
      `• 24 horas de acceso completo\n` +
      `• Grupo privado de señales VIP\n` +
      `• Alertas en tiempo real\n` +
      `• Sin compromiso\n\n` +
      `<i>Tu prueba comenzará automáticamente cuando obtengas acceso al grupo.</i>`;

    const buttons: any[] = [];
    if (inviteUrl) {
      buttons.push([Markup.button.url('🚀 ENTRAR AL GRUPO', inviteUrl)]);
    }
    buttons.push([
      Markup.button.callback('✅ Ya entré al grupo', 'sub:check_joined'),
      Markup.button.callback('📊 Mi Cuenta', 'sub:my_status'),
    ]);
    buttons.push([Markup.button.callback('💳 Ver Opciones de Pago', 'sub:pay_options')]);

    await ctx.reply(welcomeText, {
      parse_mode: 'HTML',
      reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
    });
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error in /start for ${telegramId}: ${err?.message || err}`);
    await ctx.reply('⚠️ Ocurrió un error al procesar tu solicitud. Por favor intenta nuevamente con /start.');
  }
}

export async function handlePublicStatus(ctx: Context) {
  if (!ctx.from) return;
  const telegramId = ctx.from.id;

  try {
    const subscriber = await SubscriptionService.getOrCreateSubscriber(telegramId, ctx.from.username, ctx.from.first_name);

    // Si está pendiente, verificar si ya se unió al grupo
    if (subscriber.status === 'pending' && !subscriber.trialStartedAt) {
      const isMember = await InviteService.isGroupMember(ctx.telegram as any, telegramId);
      if (isMember) {
        await SubscriptionService.activateTrial(telegramId, ctx.telegram as any);
        subscriber.status = 'trial';
      }
    }

    const statusData = SubscriptionService.formatAccountStatus(subscriber);

    if (ctx.callbackQuery) {
      await ctx.editMessageText(statusData.body, {
        parse_mode: 'HTML',
        ...statusData.keyboard,
      });
      await ctx.answerCbQuery().catch(() => {});
    } else {
      await ctx.reply(statusData.body, {
        parse_mode: 'HTML',
        ...statusData.keyboard,
      });
    }
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error in /status for ${telegramId}: ${err?.message}`);
    if (ctx.callbackQuery) await ctx.answerCbQuery('Error al cargar estado.').catch(() => {});
  }
}

export async function handlePayOptions(ctx: Context) {
  const text =
    `💎 <b>FOMO RADAR PRO</b>\n\n` +
    `30 días de acceso completo al canal VIP de señales.\n\n` +
    `<b>Precio:</b>\n` +
    `$${config.subscriptionPriceUsd} USD\n\n` +
    `Selecciona cómo quieres pagar:`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('💵 USDC (Solana)', 'sub:pay_usdc'), Markup.button.callback('◎ SOL (Solana)', 'sub:pay_sol')],
    [Markup.button.callback('❓ ¿Cómo funciona?', 'sub:help')],
    [Markup.button.callback('⬅️ Volver a Mi Cuenta', 'sub:my_status')],
  ]);

  if (ctx.callbackQuery) {
    await ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard }).catch(() => {});
    await ctx.answerCbQuery().catch(() => {});
  } else {
    await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
  }
}

export async function handlePayUsdc(ctx: Context) {
  if (!ctx.from) return;
  const telegramId = ctx.from.id;

  try {
    const quote = PaymentQuoteService.getQuote('USDC', telegramId);
    userTxSessions.set(telegramId, { awaitingTx: true, methodId: 'USDC', createdAt: Date.now() });

    const text =
      `💵 <b>PAGO CON USDC</b>\n\n` +
      `<b>Importe:</b>\n` +
      `<code>${quote.requiredAmountFormatted}</code>\n\n` +
      `<b>Red:</b>\n` +
      `Solana (SPL Token)\n\n` +
      `<b>Wallet de Tesorería:</b>\n` +
      `<code>${quote.treasuryWallet}</code>\n\n` +
      `Envía exactamente <b>${quote.requiredAmount} USDC</b> a la dirección indicada arriba.\n\n` +
      `<i>Después de enviar el pago, pulsa el botón de abajo o envía directamente la firma de la transacción (TX hash).</i>`;

    const buttons: any[] = [];
    if (quote.phantomDeepLink) {
      buttons.push([Markup.button.url('📱 Pagar con Phantom / Wallet', quote.phantomDeepLink)]);
    }
    buttons.push([Markup.button.callback('✅ YA REALICÉ EL PAGO', 'sub:prompt_tx_usdc')]);
    buttons.push([Markup.button.callback('⬅️ Elegir otra moneda', 'sub:pay_options')]);

    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup }).catch(() => {});
      await ctx.answerCbQuery().catch(() => {});
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup });
    }
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error generating USDC quote: ${err?.message}`);
    if (ctx.callbackQuery) await ctx.answerCbQuery('Error al cotizar USDC.').catch(() => {});
  }
}

export async function handlePaySol(ctx: Context) {
  if (!ctx.from) return;
  const telegramId = ctx.from.id;

  try {
    const quote = PaymentQuoteService.getQuote('SOL', telegramId);
    userTxSessions.set(telegramId, { awaitingTx: true, methodId: 'SOL', createdAt: Date.now() });

    const text =
      `◎ <b>PAGO CON SOL</b>\n\n` +
      `<b>Importe estimado:</b>\n` +
      `<code>${quote.requiredAmountFormatted}</code>\n\n` +
      `<b>Valor:</b>\n` +
      `≈ $${quote.targetPriceUsd} USD\n\n` +
      `<b>Red:</b>\n` +
      `Solana\n\n` +
      `<b>Wallet de Tesorería:</b>\n` +
      `<code>${quote.treasuryWallet}</code>\n\n` +
      `⚠️ <i>El importe se calcula utilizando la cotización actual ($${quote.priceUsd.toFixed(2)} USD/SOL) con un 2% de tolerancia.\n` +
      `Cotización válida por 15 minutos.</i>\n\n` +
      `Después de enviar el pago:`;

    const buttons: any[] = [];
    if (quote.phantomDeepLink) {
      buttons.push([Markup.button.url('📱 Pagar con Phantom / Wallet', quote.phantomDeepLink)]);
    }
    buttons.push([Markup.button.callback('✅ YA REALICÉ EL PAGO', 'sub:prompt_tx_sol')]);
    buttons.push([Markup.button.callback('⬅️ Elegir otra moneda', 'sub:pay_options')]);

    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup }).catch(() => {});
      await ctx.answerCbQuery().catch(() => {});
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup });
    }
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error generating SOL quote: ${err?.message}`);
    if (ctx.callbackQuery) await ctx.answerCbQuery('Error al cotizar SOL.').catch(() => {});
  }
}

export async function handlePromptTx(ctx: Context, method: 'USDC' | 'SOL') {
  if (!ctx.from) return;
  userTxSessions.set(ctx.from.id, { awaitingTx: true, methodId: method, createdAt: Date.now() });

  const text =
    `✍️ <b>ENVÍA LA FIRMA DE TU TRANSACCIÓN</b>\n\n` +
    `Por favor, pega aquí en el chat el hash / firma (TX signature) de tu transferencia en Solana.\n\n` +
    `<i>Ejemplo: 4uQeV8j4...</i>\n\n` +
    `Nuestro sistema comprobará la transacción directamente en la blockchain en unos segundos.`;

  const keyboard = Markup.inlineKeyboard([[Markup.button.callback('⬅️ Cancelar', 'sub:pay_options')]]);

  if (ctx.callbackQuery) {
    await ctx.editMessageText(text, { parse_mode: 'HTML', ...keyboard }).catch(() => {});
    await ctx.answerCbQuery().catch(() => {});
  } else {
    await ctx.reply(text, { parse_mode: 'HTML', ...keyboard });
  }
}

export async function handleIncomingTxText(ctx: Context) {
  if (!ctx.from || !ctx.message || !('text' in ctx.message)) return false;
  const text = ctx.message.text.trim();
  const telegramId = ctx.from.id;

  // Comprobar si parece una firma base58 de Solana (longitud típica 64-100 caracteres)
  const isBase58Signature = /^[1-9A-HJ-NP-za-km-z]{64,100}$/.test(text);

  if (!isBase58Signature && !isAwaitingTx(telegramId)) {
    return false; // No es para nosotros, dejar continuar
  }

  if (!isBase58Signature && isAwaitingTx(telegramId)) {
    await ctx.reply(
      `⚠️ El texto enviado no parece una firma de transacción válida de Solana.\n\n` +
        `Asegúrate de copiar la firma completa (TX Hash de 87-88 caracteres).`,
      {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('💳 Ver wallets de pago', 'sub:pay_options')],
          [Markup.button.callback('❓ Ayuda', 'sub:help')],
        ]).reply_markup,
      }
    );
    return true;
  }

  // Notificar al usuario que comenzó la verificación on-chain
  const statusMsg = await ctx.reply(
    `🔄 <b>Verificando tu pago...</b>\n\n` +
      `Estamos comprobando la transacción directamente en Solana. Por favor espera unos segundos...`,
    { parse_mode: 'HTML' }
  );

  try {
    const verification = await PaymentVerificationService.verifyPayment(text, telegramId);

    if (verification.valid) {
      const { subscriber, newInviteLink } = await SubscriptionService.applyVerifiedPayment(
        telegramId,
        verification,
        ctx.telegram as any
      );

      // Limpiar sesión de espera
      userTxSessions.delete(telegramId);

      const expDateStr = subscriber.subscriptionExpiresAt
        ? subscriber.subscriptionExpiresAt.toLocaleDateString('es-ES', { timeZone: 'UTC' })
        : '30 días';

      let successText =
        `🎉 <b>¡PAGO CONFIRMADO!</b>\n\n` +
        `Tu membresía <b>FOMO Radar PRO</b> está activa.\n\n` +
        `📅 <b>Duración:</b> 30 días\n` +
        `📅 <b>Vencimiento:</b> ${expDateStr} UTC\n\n` +
        `🚀 Tu acceso al grupo privado de señales está listo.`;

      const buttons: any[] = [];
      if (newInviteLink) {
        buttons.push([Markup.button.url('🚀 ENTRAR AL GRUPO VIP', newInviteLink)]);
      }
      buttons.push([Markup.button.callback('📊 Mi Cuenta', 'sub:my_status')]);

      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        successText,
        {
          parse_mode: 'HTML',
          reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
        }
      );
    } else {
      const errorText =
        `⚠️ <b>No pudimos validar el pago.</b>\n\n` +
        `<b>Motivo:</b>\n` +
        `${verification.errorMessage || 'Transacción no válida o insuficiente.'}\n\n` +
        `<b>Posibles causas:</b>\n` +
        `• La transacción aún no está confirmada por la red.\n` +
        `• El token o el importe transferido es menor a $200 USD.\n` +
        `• La wallet destino no coincide con la tesorería oficial.\n` +
        `• La transacción ya fue utilizada previamente.\n\n` +
        `<i>Si acabas de enviar el pago, espera 15 segundos a que confirme y vuelve a intentarlo.</i>`;

      const buttons = [
        [Markup.button.callback('🔄 Intentar Nuevamente', 'sub:prompt_tx_usdc')],
        [Markup.button.callback('💳 Ver Datos de Pago', 'sub:pay_options')],
        [Markup.button.callback('💬 Soporte', 'sub:help')],
      ];

      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        errorText,
        {
          parse_mode: 'HTML',
          reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
        }
      );
    }
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error verifying tx ${text}: ${err?.message || err}`);
    await ctx.telegram.editMessageText(
      ctx.chat!.id,
      statusMsg.message_id,
      undefined,
      `⚠️ Ocurrió un error al procesar la verificación. Por favor intenta nuevamente o contacta a soporte.`,
      {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('🔄 Reintentar', 'sub:pay_options')],
          [Markup.button.callback('💬 Soporte', 'sub:help')],
        ]).reply_markup,
      }
    );
  }

  return true;
}

export async function handlePublicHelp(ctx: Context) {
  const helpText =
    `❓ <b>PREGUNTAS FRECUENTES (FAQ)</b>\n\n` +
    `<b>¿Cómo funciona la prueba gratuita?</b>\n` +
    `Disfrutas de 24 horas de acceso completo al grupo de señales desde el momento en que ingresas.\n\n` +
    `<b>¿Cuánto cuesta la suscripción?</b>\n` +
    `$200 USD por 30 días de acceso continuo a todas las señales FOMO Radar.\n\n` +
    `<b>¿Qué monedas se aceptan?</b>\n` +
    `Aceptamos USDC (SPL Token en Solana) y SOL nativo.\n\n` +
    `<b>¿Cuánto tarda en activarse mi pago?</b>\n` +
    `La activación es inmediata tras comprobar la transacción en la blockchain de Solana.\n\n` +
    `<b>¿Pierdo días si renuevo antes de vencer?</b>\n` +
    `No, los 30 días se añaden al final de tu fecha de expiración actual.\n\n` +
    `<b>¿Qué ocurre al terminar las 24 horas?</b>\n` +
    `Tienes 2 horas de período de gracia para abonar tu membresía antes de ser retirado automáticamente.`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('💳 Ver Opciones de Pago', 'sub:pay_options')],
    [Markup.button.callback('📊 Mi Cuenta', 'sub:my_status')],
  ]);

  if (ctx.callbackQuery) {
    await ctx.editMessageText(helpText, { parse_mode: 'HTML', ...keyboard }).catch(() => {});
    await ctx.answerCbQuery().catch(() => {});
  } else {
    await ctx.reply(helpText, { parse_mode: 'HTML', ...keyboard });
  }
}

/**
 * Registra todos los handlers de suscripción en la instancia de Telegraf.
 */
export function registerSubscriptionHandlers(bot: Telegraf) {
  // Callbacks de navegación del suscriptor
  bot.action('sub:my_status', handlePublicStatus);
  bot.action('sub:pay_options', handlePayOptions);
  bot.action('sub:pay_usdc', handlePayUsdc);
  bot.action('sub:pay_sol', handlePaySol);
  bot.action('sub:help', handlePublicHelp);

  bot.action('sub:prompt_tx_usdc', async (ctx) => handlePromptTx(ctx, 'USDC'));
  bot.action('sub:prompt_tx_sol', async (ctx) => handlePromptTx(ctx, 'SOL'));

  bot.action('sub:check_joined', async (ctx) => {
    if (!ctx.from) return;
    const isMember = await InviteService.isGroupMember(bot, ctx.from.id);
    if (isMember) {
      await ctx.answerCbQuery('✅ ¡Membresía detectada! Iniciando tu prueba...', { show_alert: true }).catch(() => {});
      await SubscriptionService.activateTrial(ctx.from.id, bot);
      await handlePublicStatus(ctx);
    } else {
      await ctx.answerCbQuery('⏳ Aún no detectamos tu ingreso al grupo. Únete usando el enlace.', { show_alert: true }).catch(() => {});
    }
  });

  bot.action('sub:get_invite', async (ctx) => {
    if (!ctx.from) return;
    const link = await InviteService.createIndividualInviteLink(bot, ctx.from.id, 'trial');
    if (link) {
      await ctx.editMessageText(
        `🚀 <b>Tu enlace de acceso exclusivo:</b>\n\n${link}\n\n` +
          `<i>Toca el enlace para unirte al grupo privado de señales.</i>`,
        {
          parse_mode: 'HTML',
          reply_markup: Markup.inlineKeyboard([
            [Markup.button.url('🚀 ENTRAR AL GRUPO', link)],
            [Markup.button.callback('✅ Ya entré, verificar', 'sub:check_joined')],
          ]).reply_markup,
        }
      );
    } else {
      await ctx.answerCbQuery('⚠️ No se pudo generar el enlace. Intenta más tarde.', { show_alert: true }).catch(() => {});
    }
  });

  // Evento chat_member: activación automática del trial al ingresar al grupo de señales
  bot.on('chat_member', async (ctx) => {
    try {
      const update = ctx.chatMember;
      const targetChatId = config.pulseAlertChatId;

      if (ctx.chat.id.toString() !== targetChatId.toString()) return;

      const newStatus = update.new_chat_member.status;
      const oldStatus = update.old_chat_member.status;
      const isJoining =
        !['member', 'administrator', 'creator', 'restricted'].includes(oldStatus) &&
        ['member', 'restricted'].includes(newStatus);

      if (isJoining) {
        const userId = update.new_chat_member.user.id;
        const subscriber = await Subscriber.findOne({ telegramId: userId });
        if (subscriber && subscriber.status === 'pending' && !subscriber.trialStartedAt) {
          logger.info(`[SUBSCRIPTION] User ${userId} joined group via chat_member event. Activating trial.`);
          await SubscriptionService.activateTrial(userId, bot);
        }
      }
    } catch (err: any) {
      logger.warn(`[SUBSCRIPTION] Error handling chat_member update: ${err?.message}`);
    }
  });
}
