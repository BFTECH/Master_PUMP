import cron from 'node-cron';
import { Telegraf, Markup } from 'telegraf';
import { config } from '../shared/config';
import { logger } from '../shared/logger';
import Subscriber from '../models/Subscriber';
import { InviteService } from '../services/subscription/InviteService';

export class SubscriptionLifecycleCron {
  private isRunning = false;
  private bot: Telegraf | null = null;

  constructor() {
    if (config.telegramToken) {
      this.bot = new Telegraf(config.telegramToken);
    } else {
      logger.warn('[SUBSCRIPTION_CRON] TELEGRAM_TOKEN missing. Lifecycle alerts disabled.');
    }
  }

  public start(): void {
    // Runs every 2 minutes (low resource usage, batched streaming)
    cron.schedule('*/2 * * * *', async () => {
      if (this.isRunning) return;
      this.isRunning = true;
      try {
        await this.runCycle();
      } catch (err: any) {
        logger.error(`[SUBSCRIPTION_CRON] Cycle error: ${err?.message || err}`);
      } finally {
        this.isRunning = false;
      }
    });

    logger.info('[SUBSCRIPTION_CRON] initialized (runs every 2 mins).');
  }

  /**
   * Runs a complete pass of lifecycle management.
   */
  public async runCycle(): Promise<void> {
    if (!this.bot) return;

    await this.processRenewalReminders();
    await this.processExpiredActiveSubscriptions();
  }

  /**
   * 1. 48-hour renewal reminder for active memberships
   * Concurrency Guard: Atomic CAS
   */
  private async processRenewalReminders(): Promise<void> {
    if (!this.bot) return;
    const now = Date.now();
    const threshold48h = new Date(now + config.subscriptionRenewalReminderHours * 3600 * 1000);

    const expiringActive = await Subscriber.find({
      status: 'active',
      subscriptionExpiresAt: { $lte: threshold48h, $gt: new Date(now) },
      renewalReminderSent: { $ne: true },
    })
      .limit(20)
      .exec();

    for (const candidate of expiringActive) {
      try {
        const sub = await Subscriber.findOneAndUpdate(
          { _id: candidate._id, renewalReminderSent: { $ne: true } },
          { $set: { renewalReminderSent: true } },
          { new: true }
        );
        if (!sub) continue;

        const expiresDateStr = sub.subscriptionExpiresAt
          ? sub.subscriptionExpiresAt.toLocaleDateString('en-US', { timeZone: 'UTC' })
          : 'in 48 hours';

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `💎 <b>RENEWAL NOTICE</b>\n\n` +
            `Your FOMO Radar membership expires on <b>${expiresDateStr} UTC</b>.\n\n` +
            `You can renew or upgrade today; any remaining days will be preserved and added to your next ${config.subscriptionDurationDays}-day period.\n\n` +
            `🚀 PRO: $${config.subscriptionPriceProUsd} USDC · 👑 ELITE: $${config.subscriptionPriceEliteUsd} USDC`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('🔄 Renew / Upgrade Plan', 'sub:pay_options')],
              [Markup.button.callback('📊 My Account', 'sub:my_status')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }
  }

  /**
   * 2. Active memberships that expired -> Soft-kick and notify
   * Concurrency Guard: Compare-And-Swap (CAS) via findOneAndUpdate
   */
  private async processExpiredActiveSubscriptions(): Promise<void> {
    if (!this.bot) return;
    const now = new Date();

    const expiredActives = await Subscriber.find({
      status: 'active',
      subscriptionExpiresAt: { $lte: now },
    })
      .limit(20)
      .exec();

    for (const candidate of expiredActives) {
      try {
        const sub = await Subscriber.findOneAndUpdate(
          { _id: candidate._id, status: 'active' },
          {
            $set: {
              status: 'expired',
              expirationNotified: true,
              kickedNotified: true,
            },
          },
          { new: true }
        );

        if (!sub) continue;

        logger.info(`[SUBSCRIPTION] Active membership expired for telegramId=${sub.telegramId}. Soft-kicking.`);

        // Soft-kick from VIP group
        await InviteService.softKickMember(this.bot, sub.telegramId);

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `🔴 <b>YOUR VIP MEMBERSHIP HAS EXPIRED</b>\n\n` +
            `Your ${config.subscriptionDurationDays}-day access to the VIP signals group has concluded.\n\n` +
            `You can reactivate your membership at any time. Upon payment, you will automatically receive a new link to re-enter the signals group.\n\n` +
            `📢 <b>Free Signals:</b> In the meantime, you can continue tracking real-time signals on our open channel: <a href="https://t.me/fomoradar_free">@fomoradar_free</a>\n\n` +
            `Available Plans:\n` +
            `🚀 <b>PRO:</b> $${config.subscriptionPriceProUsd} USDC / ${config.subscriptionDurationDays}d\n` +
            `👑 <b>ELITE:</b> $${config.subscriptionPriceEliteUsd} USDC / ${config.subscriptionDurationDays}d`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 Reactivate VIP Pass', 'sub:pay_options')],
              [Markup.button.url('📢 Open Free Channel', 'https://t.me/fomoradar_free')],
              [Markup.button.callback('❓ Support', 'sub:help')],
            ]).reply_markup,
          }
        );
      } catch (err: any) {
        logger.warn(`[SUBSCRIPTION_CRON] Expiration handling failed for ${candidate.telegramId}: ${err?.message}`);
      }
    }
  }
}

export const subscriptionLifecycleCron = new SubscriptionLifecycleCron();
