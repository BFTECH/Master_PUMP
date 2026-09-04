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
   * @deprecated Trial has been superseded by the permanent Free Community Channel (@fomoradar_free).
   */
  public static async activateTrial(telegramId: number, bot?: Telegraf): Promise<ISubscriber> {
    const subscriber = await Subscriber.findOne({ telegramId });
    if (!subscriber) {
      throw new Error(`Suscriptor no encontrado para telegramId=${telegramId}`);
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

    if (subscriber.status === 'kicked' || subscriber.status === 'expired') {
      const body =
        `🔴 <b>VIP ACCESS EXPIRED</b>\n\n` +
        `Your access to the FOMO Radar VIP signals group has expired.\n\n` +
        `You can reactivate your membership at any time. Once payment is confirmed on Solana, your access link will be regenerated immediately.\n\n` +
        `📢 <b>Free Signals:</b> In the meantime, you can follow real-time FOMO & Convergence signals 100% free on our open channel:\n` +
        `👉 <a href="https://t.me/fomoradar_free">@fomoradar_free</a>\n\n` +
        `Available Plans:\n` +
        `• 🚀 <b>PRO Trader:</b> $${config.subscriptionPriceProUsd} USD / ${config.subscriptionDurationDays}d\n` +
        `• 👑 <b>ELITE Syndicate:</b> $${config.subscriptionPriceEliteUsd} USD / ${config.subscriptionDurationDays}d`;

      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('💳 Reactivate VIP Pass', 'sub:pay_options')],
        [Markup.button.url('📢 Open Free Channel', 'https://t.me/fomoradar_free')],
        [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('❓ Help & Support', 'sub:help')],
      ]);

      return { title: '🔴 ACCESS EXPIRED', body, hasAccess: false, keyboard };
    }

    // Default: Community Free Tier / Pending
    const body =
      `📊 <b>YOUR ACCOUNT</b>\n\n` +
      `Tier: ⚪ <b>COMMUNITY FREE TIER</b>\n` +
      `VIP Group Access: ❌ <b>INACTIVE</b>\n\n` +
      `📢 <b>FREE SIGNALS FOREVER:</b>\n` +
      `Follow real-time ⚡ FOMO and 👥 CONVERGENCE alerts 100% free with zero commitment on our community channel:\n` +
      `👉 <a href="https://t.me/fomoradar_free">@fomoradar_free</a>\n\n` +
      `💎 <b>UPGRADE TO VIP:</b>\n` +
      `Unlock Super Moons, Smart Money multi-wallet convergence, D1-D3 filters, and dedicated desk channels:\n` +
      `• 🚀 <b>PRO Trader:</b> $${config.subscriptionPriceProUsd} USD / ${config.subscriptionDurationDays}d\n` +
      `• 👑 <b>ELITE Syndicate:</b> $${config.subscriptionPriceEliteUsd} USD / ${config.subscriptionDurationDays}d`;

    const keyboard = Markup.inlineKeyboard([
      [Markup.button.url('📢 Open Free Channel (@fomoradar_free)', 'https://t.me/fomoradar_free')],
      [Markup.button.callback('💎 View VIP Plans & Pricing', 'sub:pay_options')],
      [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('❓ Help & Support', 'sub:help')],
    ]);

    return { title: '📊 FREE TIER', body, hasAccess: false, keyboard };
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
