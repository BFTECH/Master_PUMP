import { Telegraf, Markup } from 'telegraf';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';
import Subscriber, { ISubscriber } from '../../models/Subscriber';
import SubscriptionPayment from '../../models/SubscriptionPayment';
import { InviteService } from './InviteService';
import { PaymentVerificationResult } from './PaymentTypes';

export class SubscriptionService {
  /**
   * Obtiene o inicializa el registro del suscriptor en la base de datos.
   */
  public static async getOrCreateSubscriber(
    telegramId: number,
    username?: string,
    firstName?: string
  ): Promise<ISubscriber> {
    let subscriber = await Subscriber.findOne({ telegramId });

    if (!subscriber) {
      subscriber = await Subscriber.create({
        telegramId,
        username,
        firstName,
        status: 'pending',
        trialReminders: {
          reminder6hSent: false,
          reminder1hSent: false,
          reminder30mSent: false,
        },
        renewalReminderSent: false,
      });
      logger.info(`[SUBSCRIPTION] Created new subscriber record for telegramId=${telegramId}`);
    } else {
      let changed = false;
      if (username && subscriber.username !== username) {
        subscriber.username = username;
        changed = true;
      }
      if (firstName && subscriber.firstName !== firstName) {
        subscriber.firstName = firstName;
        changed = true;
      }
      if (changed) await subscriber.save();
    }

    return subscriber;
  }

  /**
   * Activa el período de prueba de 24 horas para un usuario.
   * Regla anti-abuso: Si el usuario ya inició o completó un trial antes, no se le concede uno nuevo.
   */
  public static async activateTrial(telegramId: number, bot?: Telegraf): Promise<ISubscriber> {
    const subscriber = await Subscriber.findOne({ telegramId });
    if (!subscriber) {
      throw new Error(`Suscriptor no encontrado para telegramId=${telegramId}`);
    }

    // Si ya tuvo un trial anteriormente, no se duplica
    if (subscriber.trialStartedAt) {
      logger.warn(`[SUBSCRIPTION] User ${telegramId} attempted duplicate trial. Current status=${subscriber.status}`);
      return subscriber;
    }

    const now = new Date();
    const trialEnds = new Date(now.getTime() + config.trialDurationHours * 3600 * 1000);

    subscriber.status = 'trial';
    subscriber.trialStartedAt = now;
    subscriber.trialEndsAt = trialEnds;
    subscriber.joinedGroupAt = now;
    await subscriber.save();

    logger.info(`[SUBSCRIPTION] Trial started telegramId=${telegramId} endsAt=${trialEnds.toISOString()}`);

    if (bot) {
      try {
        await bot.telegram.sendMessage(
          telegramId,
          `🎉 <b>¡BIENVENIDO AL GRUPO DE SEÑALES!</b>\n\n` +
            `Tu prueba gratuita de <b>${config.trialDurationHours} horas</b> acaba de comenzar.\n\n` +
            `⏱ <b>Finaliza el:</b> ${trialEnds.toLocaleString('es-ES', { timeZone: 'UTC' })} UTC\n\n` +
            `Disfruta de las alertas de Smart Money en tiempo real.\n` +
            `Puedes consultar tu tiempo restante con /mi_cuenta`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('📊 Mi Cuenta', 'sub:my_status')],
              [Markup.button.callback('💳 Opciones de Pago', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (err) {
        // El usuario puede haber bloqueado el bot
      }
    }

    return subscriber;
  }

  /**
   * Formatea el estado del suscriptor para el comando /status o /mi_cuenta.
   */
  public static formatAccountStatus(subscriber: ISubscriber): {
    title: string;
    body: string;
    hasAccess: boolean;
    keyboard: any;
  } {
    const now = Date.now();

    if (subscriber.status === 'active') {
      const expiresAt = subscriber.subscriptionExpiresAt ? subscriber.subscriptionExpiresAt.getTime() : now;
      const diffMs = Math.max(0, expiresAt - now);
      const days = Math.floor(diffMs / (24 * 3600 * 1000));
      const hours = Math.floor((diffMs % (24 * 3600 * 1000)) / (3600 * 1000));

      const timeStr = `${days} días, ${hours} horas`;
      const dateStr = subscriber.subscriptionExpiresAt
        ? subscriber.subscriptionExpiresAt.toLocaleDateString('es-ES', { timeZone: 'UTC' })
        : 'Indefinido';

      const body =
        `💎 <b>FOMO RADAR PRO</b>\n\n` +
        `Estado: 🟢 <b>SUSCRIPCIÓN ACTIVA</b>\n` +
        `⏱ Tiempo restante: <b>${timeStr}</b>\n` +
        `📅 Vence el: <b>${dateStr} UTC</b>\n` +
        `Acceso al grupo: ✅ <b>HABILITADO</b>\n\n` +
        `Puedes renovar anticipadamente en cualquier momento conservando todos tus días restantes.`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Renovar Membresía', 'sub:pay_options')],
        [Markup.button.callback('❓ Ayuda / Soporte', 'sub:help')],
      ]);

      return { title: '🟢 TU ACCESO', body, hasAccess: true, keyboard };
    }

    if (subscriber.status === 'trial') {
      const endsAt = subscriber.trialEndsAt ? subscriber.trialEndsAt.getTime() : now;
      const diffMs = Math.max(0, endsAt - now);
      const hours = Math.floor(diffMs / (3600 * 1000));
      const mins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));

      const timeStr = `${hours}h ${mins}m`;

      const body =
        `🟢 <b>TU ACCESO</b>\n\n` +
        `Estado: 🎁 <b>PRUEBA GRATUITA</b>\n\n` +
        `⏱ <b>Tiempo restante:</b>\n` +
        `<b>${timeStr}</b>\n\n` +
        `Acceso al grupo: ✅ <b>ACTIVO</b>\n\n` +
        `Después de tu prueba:\n` +
        `💎 <b>FOMO Radar PRO</b>\n` +
        `200 USDC / 30 días`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('💳 Ver Opciones de Pago', 'sub:pay_options')],
        [Markup.button.callback('🔄 Actualizar', 'sub:my_status')],
      ]);

      return { title: '🟢 TU ACCESO', body, hasAccess: true, keyboard };
    }

    if (subscriber.status === 'grace_period') {
      const endsAt = subscriber.gracePeriodEndsAt ? subscriber.gracePeriodEndsAt.getTime() : now;
      const diffMs = Math.max(0, endsAt - now);
      const hours = Math.floor(diffMs / (3600 * 1000));
      const mins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));

      const timeStr = `${hours}h ${mins}m`;

      const body =
        `🔴 <b>PERÍODO DE GRACIA</b>\n\n` +
        `Estado: ⚠️ <b>PRUEBA FINALIZADA</b>\n\n` +
        `⏱ <b>Tiempo de gracia restante:</b>\n` +
        `<b>${timeStr}</b>\n\n` +
        `⚠️ <i>Si no se registra el pago antes de que termine el tiempo, serás retirado automáticamente del grupo de señales.</i>\n\n` +
        `💎 <b>FOMO Radar PRO</b>\n` +
        `200 USDC / 30 días`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('💳 Pagar Ahora (200 USDC)', 'sub:pay_options')],
        [Markup.button.callback('🔄 Actualizar', 'sub:my_status')],
      ]);

      return { title: '🔴 PERÍODO DE GRACIA', body, hasAccess: true, keyboard };
    }

    if (subscriber.status === 'kicked' || subscriber.status === 'expired') {
      const body =
        `🔴 <b>ACCESO FINALIZADO</b>\n\n` +
        `Tu acceso a FOMO Radar ha expirado.\n\n` +
        `Puedes reactivar tu membresía en cualquier momento. Al confirmar tu pago, recibirás un nuevo enlace de acceso inmediato al grupo de señales.\n\n` +
        `💎 <b>FOMO Radar PRO</b>\n` +
        `200 USDC / 30 días`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('💳 Reactivar Acceso', 'sub:pay_options')],
        [Markup.button.callback('❓ Soporte', 'sub:help')],
      ]);

      return { title: '🔴 ACCESO FINALIZADO', body, hasAccess: false, keyboard };
    }

    // Estado 'pending'
    const body =
      `⏳ <b>REGISTRO PENDIENTE</b>\n\n` +
      `Aún no has ingresado al grupo de señales.\n\n` +
      `🎁 Tienes <b>24 horas de prueba gratuita</b> listas para comenzar en cuanto te unas al grupo.`;

    const keyboard = Markup.inlineKeyboard([
      subscriber.lastInviteLink
        ? [Markup.button.url('🚀 Entrar al Grupo', subscriber.lastInviteLink)]
        : [Markup.button.callback('🚀 Obtener Enlace', 'sub:get_invite')],
      [Markup.button.callback('🔄 Ya me uní, verificar', 'sub:check_joined')],
    ]);

    return { title: '⏳ PENDIENTE', body, hasAccess: false, keyboard };
  }

  /**
   * Aplica un pago verificado con éxito:
   * - Otorga 30 días de acceso (si ya tenía días, se suman al vencimiento actual).
   * - Si el usuario estaba fuera del grupo (kicked/expired), genera un nuevo enlace de acceso.
   * - Actualiza el estado a 'active'.
   */
  public static async applyVerifiedPayment(
    telegramId: number,
    verification: PaymentVerificationResult,
    bot: Telegraf
  ): Promise<{ subscriber: ISubscriber; newInviteLink?: string }> {
    const subscriber = await this.getOrCreateSubscriber(telegramId);
    const now = new Date();

    let newExpiresAt: Date;
    // Renovación anticipada: se suman 30 días a la fecha de vencimiento actual
    if (subscriber.status === 'active' && subscriber.subscriptionExpiresAt && subscriber.subscriptionExpiresAt > now) {
      newExpiresAt = new Date(
        subscriber.subscriptionExpiresAt.getTime() + config.subscriptionDurationDays * 24 * 3600 * 1000
      );
    } else {
      newExpiresAt = new Date(now.getTime() + config.subscriptionDurationDays * 24 * 3600 * 1000);
    }

    // Registrar pago en MongoDB
    await SubscriptionPayment.create({
      txSignature: verification.txSignature,
      telegramId,
      paymentMethod: verification.methodId || 'USDC',
      symbol: verification.symbol || 'USDC',
      network: 'Solana',
      amount: verification.amountTransferred || 200,
      amountUsd: verification.amountUsd || 200,
      payerAddress: verification.payerAddress || '',
      treasuryWallet: verification.treasuryWallet || config.subscriptionTreasuryWallet,
      verifiedAt: now,
      subscriptionDays: config.subscriptionDurationDays,
    });

    // Actualizar estado del suscriptor
    subscriber.status = 'active';
    subscriber.subscriptionStartedAt = subscriber.subscriptionStartedAt || now;
    subscriber.subscriptionExpiresAt = newExpiresAt;
    subscriber.renewalReminderSent = false;
    subscriber.gracePeriodNotified = false;
    subscriber.kickedNotified = false;

    // Si estaba expulsado o no estaba en el grupo, generar nuevo invite
    let newInviteLink: string | undefined;
    const isMember = await InviteService.isGroupMember(bot, telegramId);
    if (!isMember) {
      const link = await InviteService.createIndividualInviteLink(bot, telegramId, 'pro');
      if (link) {
        newInviteLink = link;
        subscriber.lastInviteLink = link;
      }
    }

    await subscriber.save();
    logger.info(`[SUBSCRIPTION] Activated PRO for telegramId=${telegramId} expiresAt=${newExpiresAt.toISOString()}`);

    return { subscriber, newInviteLink };
  }
}
