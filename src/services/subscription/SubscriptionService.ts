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
          `🎉 <b>WELCOME TO THE SIGNALS GROUP!</b>\n\n` +
            `Your <b>${config.trialDurationHours}-hour free trial</b> has officially started.\n\n` +
            `⏱ <b>Ends at:</b> ${trialEnds.toLocaleString('en-US', { timeZone: 'UTC' })} UTC\n\n` +
            `Enjoy real-time Smart Money signals.\n` +
            `You can check your remaining time anytime with /status or /my_account`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('📊 My Account', 'sub:my_status')],
              [Markup.button.callback('💳 Payment Options', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (err) {
        // User may have blocked the bot
      }
    }

    return subscriber;
  }

  /**
   * Formats the subscriber status for /status or /my_account command.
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

      const timeStr = `${days}d ${hours}h`;
      const dateStr = subscriber.subscriptionExpiresAt
        ? subscriber.subscriptionExpiresAt.toLocaleDateString('en-US', { timeZone: 'UTC' })
        : 'Indefinite';

      const tierBadge = subscriber.tier === 'ELITE' ? '👑 ELITE SYNDICATE' : '🚀 PRO TRADER';
      const tierTitle = subscriber.tier === 'ELITE' ? '👑 FOMO RADAR ELITE' : '💎 FOMO RADAR PRO';

      const body =
        `${tierTitle}\n\n` +
        `Tier: <b>${tierBadge}</b>\n` +
        `Status: 🟢 <b>ACTIVE MEMBERSHIP</b>\n` +
        `⏱ Time remaining: <b>${timeStr}</b>\n` +
        `📅 Expires: <b>${dateStr} UTC</b>\n` +
        `Group access: ✅ <b>ENABLED</b>\n\n` +
        `You can renew or upgrade your tier at any time; your remaining days will be preserved.`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('🔄 Refresh', 'sub:my_status')],
        [Markup.button.callback('💎 Renew / Upgrade Plan', 'sub:pay_options')],
        [Markup.button.callback('❓ Help & Support', 'sub:help')],
      ]);

      return { title: '🟢 YOUR ACCESS', body, hasAccess: true, keyboard };
    }

    if (subscriber.status === 'trial') {
      const endsAt = subscriber.trialEndsAt ? subscriber.trialEndsAt.getTime() : now;
      const diffMs = Math.max(0, endsAt - now);
      const hours = Math.floor(diffMs / (3600 * 1000));
      const mins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));

      const timeStr = `${hours}h ${mins}m`;

      const body =
        `🟢 <b>YOUR ACCESS</b>\n\n` +
        `Status: 🎁 <b>FREE TRIAL</b>\n\n` +
        `⏱ <b>Time remaining:</b>\n` +
        `<b>${timeStr}</b>\n\n` +
        `Group access: ✅ <b>ACTIVE</b>\n\n` +
        `Available Plans:\n` +
        `🚀 <b>PRO Trader:</b> $${config.subscriptionPriceProUsd} USDC / ${config.subscriptionDurationDays}d\n` +
        `👑 <b>ELITE Syndicate:</b> $${config.subscriptionPriceEliteUsd} USDC / ${config.subscriptionDurationDays}d`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('🔄 Refresh', 'sub:my_status')],
        [Markup.button.callback('💳 Choose Plan & Pay', 'sub:pay_options')],
        [Markup.button.callback('❓ Help & Support', 'sub:help')],
      ]);

      return { title: '🟢 YOUR ACCESS', body, hasAccess: true, keyboard };
    }

    if (subscriber.status === 'grace_period') {
      const endsAt = subscriber.gracePeriodEndsAt ? subscriber.gracePeriodEndsAt.getTime() : now;
      const diffMs = Math.max(0, endsAt - now);
      const hours = Math.floor(diffMs / (3600 * 1000));
      const mins = Math.floor((diffMs % (3600 * 1000)) / (60 * 1000));

      const timeStr = `${hours}h ${mins}m`;

      const body =
        `🔴 <b>GRACE PERIOD</b>\n\n` +
        `Status: ⚠️ <b>TRIAL ENDED</b>\n\n` +
        `⏱ <b>Grace time remaining:</b>\n` +
        `<b>${timeStr}</b>\n\n` +
        `⚠️ <i>If payment is not confirmed before the timer ends, you will be automatically removed from the signals group.</i>\n\n` +
        `Available Plans:\n` +
        `🚀 <b>PRO:</b> $${config.subscriptionPriceProUsd} / ${config.subscriptionDurationDays}d\n` +
        `👑 <b>ELITE:</b> $${config.subscriptionPriceEliteUsd} / ${config.subscriptionDurationDays}d`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback(`💳 Choose Plan & Pay`, 'sub:pay_options')],
        [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('🔄 Refresh', 'sub:my_status')],
        [Markup.button.callback('❓ Help & Support', 'sub:help')],
      ]);

      return { title: '🔴 GRACE PERIOD', body, hasAccess: true, keyboard };
    }

    if (subscriber.status === 'kicked' || subscriber.status === 'expired') {
      const body =
        `🔴 <b>ACCESS EXPIRED</b>\n\n` +
        `Your access to FOMO Radar has expired.\n\n` +
        `You can reactivate your membership at any time. Once your payment is verified, you will immediately receive a new access link.\n\n` +
        `Available Plans:\n` +
        `🚀 <b>PRO Trader:</b> $${config.subscriptionPriceProUsd} / ${config.subscriptionDurationDays}d\n` +
        `👑 <b>ELITE Syndicate:</b> $${config.subscriptionPriceEliteUsd} / ${config.subscriptionDurationDays}d`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('💳 Reactivate Access', 'sub:pay_options')],
        [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('❓ Help & Support', 'sub:help')],
      ]);

      return { title: '🔴 ACCESS EXPIRED', body, hasAccess: false, keyboard };
    }

    // Status 'pending'
    const body =
      `⏳ <b>REGISTRATION PENDING</b>\n\n` +
      `You have not entered the signals group yet.\n\n` +
      `🎁 You have a <b>24-hour free trial</b> ready to activate as soon as you join the group.`;

    const keyboard = Markup.inlineKeyboard([
      subscriber.lastInviteLink
        ? [Markup.button.url('🚀 Enter Group', subscriber.lastInviteLink)]
        : [Markup.button.callback('🚀 Get Link', 'sub:get_invite')],
      [Markup.button.callback('🔄 Already joined, verify', 'sub:check_joined')],
      [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('❓ Help & Support', 'sub:help')],
    ]);

    return { title: '⏳ PENDING', body, hasAccess: false, keyboard };
  }

  /**
   * Aplica un pago verificado con éxito:
   * - Otorga 7 días (o período configurado) de acceso (si ya tenía días, se suman al vencimiento actual).
   * - Si el usuario estaba fuera del grupo (kicked/expired), genera un nuevo enlace de acceso.
   * - Actualiza el estado a 'active' y asigna el tier (PRO o ELITE).
   */
  public static async applyVerifiedPayment(
    telegramId: number,
    verification: PaymentVerificationResult,
    bot: Telegraf
  ): Promise<{ subscriber: ISubscriber; newInviteLink?: string }> {
    const subscriber = await this.getOrCreateSubscriber(telegramId);
    const now = new Date();
    const assignedTier = verification.tier || 'PRO';

    let newExpiresAt: Date;
    // Renovación anticipada: se suman los días de suscripción a la fecha de vencimiento actual
    if (subscriber.status === 'active' && subscriber.subscriptionExpiresAt && subscriber.subscriptionExpiresAt > now) {
      newExpiresAt = new Date(
        subscriber.subscriptionExpiresAt.getTime() + config.subscriptionDurationDays * 24 * 3600 * 1000
      );
    } else {
      newExpiresAt = new Date(now.getTime() + config.subscriptionDurationDays * 24 * 3600 * 1000);
    }

    // Registrar pago en MongoDB si no existe previamente (Idempotencia & Auto-Reconciliación)
    const existingPayment = await SubscriptionPayment.findOne({ txSignature: verification.txSignature });
    if (!existingPayment) {
      await SubscriptionPayment.create({
        txSignature: verification.txSignature,
        telegramId,
        paymentMethod: verification.methodId || 'USDC',
        symbol: verification.symbol || 'USDC',
        network: 'Solana',
        amount: verification.amountTransferred || (assignedTier === 'ELITE' ? 500 : 99),
        amountUsd: verification.amountUsd || (assignedTier === 'ELITE' ? 500 : 99),
        tier: assignedTier,
        payerAddress: verification.payerAddress || '',
        treasuryWallet: verification.treasuryWallet || config.subscriptionTreasuryWallet,
        verifiedAt: now,
        subscriptionDays: config.subscriptionDurationDays,
      });
    }

    // Actualizar estado del suscriptor
    subscriber.status = 'active';
    subscriber.tier = assignedTier;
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
    logger.info(`[SUBSCRIPTION] Activated ${assignedTier} for telegramId=${telegramId} expiresAt=${newExpiresAt.toISOString()}`);

    return { subscriber, newInviteLink };
  }
}
