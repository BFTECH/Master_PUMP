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

    await this.processTrialExpirations();
    await this.processTrialReminders();
    await this.processGraceKicks();
    await this.processRenewalReminders();
    await this.processExpiredActiveSubscriptions();
  }

  /**
   * 1. Transition: Trial expired -> Grace period (2 hours)
   * Concurrency Guard: Compare-And-Swap (CAS) via findOneAndUpdate
   */
  private async processTrialExpirations(): Promise<void> {
    if (!this.bot) return;
    const now = new Date();
    const graceEnd = new Date(now.getTime() + config.gracePeriodHours * 3600 * 1000);

    // Small batch limit to protect RAM
    const expiredTrials = await Subscriber.find({
      status: 'trial',
      trialEndsAt: { $lte: now },
    })
      .limit(20)
      .exec();

    for (const candidate of expiredTrials) {
      try {
        // Atomic CAS transition: ensures only ONE worker can claim and transition this record
        const sub = await Subscriber.findOneAndUpdate(
          { _id: candidate._id, status: 'trial' },
          {
            $set: {
              status: 'grace_period',
              gracePeriodStartedAt: now,
              gracePeriodEndsAt: graceEnd,
              gracePeriodNotified: true,
            },
          },
          { new: true }
        );

        if (!sub) continue; // Already claimed/transitioned by another concurrent tick

        logger.info(`[SUBSCRIPTION] Trial expired for telegramId=${sub.telegramId}. Grace period started.`);

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `🔴 <b>YOUR FREE TRIAL HAS ENDED</b>\n\n` +
            `Your access to the signals group is still protected for <b>${config.gracePeriodHours} hours</b>.\n\n` +
            `To continue receiving signals without interruption:\n` +
            `🚀 <b>PRO Trader:</b> $${config.subscriptionPriceProUsd} USDC / ${config.subscriptionDurationDays}d\n` +
            `👑 <b>ELITE Syndicate:</b> $${config.subscriptionPriceEliteUsd} USDC / ${config.subscriptionDurationDays}d\n\n` +
            `⏱ <b>Grace time remaining:</b> 1h 59m\n\n` +
            `<i>If payment is not confirmed within the next 2 hours, you will be automatically removed from the group.</i>`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 Choose Plan & Pay', 'sub:pay_options')],
              [Markup.button.callback('📊 My Account', 'sub:my_status')],
            ]).reply_markup,
          }
        );
      } catch (err: any) {
        logger.warn(`[SUBSCRIPTION_CRON] Failed to notify grace period for ${candidate.telegramId}: ${err?.message}`);
      }
    }
  }

  /**
   * 2. Trial reminders (6h, 1h, 30m)
   * Concurrency Guard: Atomic CAS flag updates
   */
  private async processTrialReminders(): Promise<void> {
    if (!this.bot) return;
    const now = Date.now();

    // 6h Reminder
    const threshold6h = new Date(now + config.trialReminder1Hours * 3600 * 1000);
    const subs6h = await Subscriber.find({
      status: 'trial',
      trialEndsAt: { $lte: threshold6h, $gt: new Date(now + 2 * 3600 * 1000) },
      'trialReminders.reminder6hSent': { $ne: true },
    })
      .limit(20)
      .exec();

    for (const candidate of subs6h) {
      try {
        const sub = await Subscriber.findOneAndUpdate(
          { _id: candidate._id, 'trialReminders.reminder6hSent': { $ne: true } },
          { $set: { 'trialReminders.reminder6hSent': true } },
          { new: true }
        );
        if (!sub) continue;

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `⏳ <b>Your trial ends in approximately 6 hours.</b>\n\n` +
            `To continue enjoying exclusive access to FOMO Radar:\n\n` +
            `🚀 <b>PRO Trader:</b> $${config.subscriptionPriceProUsd} USDC / ${config.subscriptionDurationDays}d\n` +
            `👑 <b>ELITE Syndicate:</b> $${config.subscriptionPriceEliteUsd} USDC / ${config.subscriptionDurationDays}d`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 View Plans & Pricing', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }

    // 1h Reminder
    const threshold1h = new Date(now + config.trialReminder2Hours * 3600 * 1000);
    const subs1h = await Subscriber.find({
      status: 'trial',
      trialEndsAt: { $lte: threshold1h, $gt: new Date(now + 35 * 60 * 1000) },
      'trialReminders.reminder1hSent': { $ne: true },
    })
      .limit(20)
      .exec();

    for (const candidate of subs1h) {
      try {
        const sub = await Subscriber.findOneAndUpdate(
          { _id: candidate._id, 'trialReminders.reminder1hSent': { $ne: true } },
          { $set: { 'trialReminders.reminder1hSent': true } },
          { new: true }
        );
        if (!sub) continue;

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `⚠️ <b>LAST HOUR OF FREE TRIAL</b>\n\n` +
            `Your free access expires in <b>1 hour</b>.\n\n` +
            `When it expires, you will enter a 2-hour grace period before being removed.\n\n` +
            `💎 <b>Secure your spot with FOMO Radar PRO</b>`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 Pay with USDC / SOL', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }

    // 30m Reminder
    const threshold30m = new Date(now + config.trialReminder3Minutes * 60 * 1000);
    const subs30m = await Subscriber.find({
      status: 'trial',
      trialEndsAt: { $lte: threshold30m, $gt: new Date(now) },
      'trialReminders.reminder30mSent': { $ne: true },
    })
      .limit(20)
      .exec();

    for (const candidate of subs30m) {
      try {
        const sub = await Subscriber.findOneAndUpdate(
          { _id: candidate._id, 'trialReminders.reminder30mSent': { $ne: true } },
          { $set: { 'trialReminders.reminder30mSent': true } },
          { new: true }
        );
        if (!sub) continue;

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `🚨 <b>30 MINUTES REMAINING</b>\n\n` +
            `Your trial is about to end.\n\n` +
            `Don't miss the next Moon signal from verified traders.`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 View Plans & Pricing', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }
  }

  /**
   * 3. Transition: Grace period expired -> Soft-kick from signals group
   * Concurrency Guard: Compare-And-Swap (CAS) via findOneAndUpdate
   */
  private async processGraceKicks(): Promise<void> {
    if (!this.bot) return;
    const now = new Date();

    const expiredGrace = await Subscriber.find({
      status: 'grace_period',
      gracePeriodEndsAt: { $lte: now },
    })
      .limit(20)
      .exec();

    for (const candidate of expiredGrace) {
      try {
        // Atomic CAS transition: ensures only ONE worker can execute the soft-kick
        const sub = await Subscriber.findOneAndUpdate(
          { _id: candidate._id, status: 'grace_period' },
          {
            $set: {
              status: 'kicked',
              kickedNotified: true,
            },
          },
          { new: true }
        );

        if (!sub) continue; // Already processed by another concurrent run

        logger.info(`[SUBSCRIPTION] Grace period expired for telegramId=${sub.telegramId}. Performing soft-kick.`);

        // Soft-kick (ban followed immediately by unban)
        await InviteService.softKickMember(this.bot, sub.telegramId);

        // Professional respectful copy without punitive language
        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `🔴 <b>Your access to FOMO Radar has expired.</b>\n\n` +
            `The 2-hour grace period has concluded without a confirmed payment.\n\n` +
            `You can reactivate your membership at any time. Upon payment, you will automatically receive a new link to re-enter the signals group.\n\n` +
            `Available Plans:\n` +
            `🚀 <b>PRO:</b> $${config.subscriptionPriceProUsd} USDC / ${config.subscriptionDurationDays}d\n` +
            `👑 <b>ELITE:</b> $${config.subscriptionPriceEliteUsd} USDC / ${config.subscriptionDurationDays}d`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 Reactivate Access', 'sub:pay_options')],
              [Markup.button.callback('❓ Support', 'sub:help')],
            ]).reply_markup,
          }
        );
      } catch (err: any) {
        logger.warn(`[SUBSCRIPTION_CRON] Soft-kick execution failed for ${candidate.telegramId}: ${err?.message}`);
      }
    }
  }

  /**
   * 4. 48-hour renewal reminder for active memberships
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
   * 5. Active memberships that expired -> Transition to grace period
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

    for (const sub of expiredActives) {
      try {
        const graceEnd = new Date(now.getTime() + config.gracePeriodHours * 3600 * 1000);
        sub.status = 'grace_period';
        sub.gracePeriodStartedAt = now;
        sub.gracePeriodEndsAt = graceEnd;
        sub.gracePeriodNotified = true;
        await sub.save();

        logger.info(`[SUBSCRIPTION] Active membership expired for telegramId=${sub.telegramId}. Grace period started.`);

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `⚠️ <b>YOUR MEMBERSHIP HAS EXPIRED</b>\n\n` +
            `Your access is still active during a <b>${config.gracePeriodHours}-hour</b> grace period.\n\n` +
            `Renew or upgrade your membership to maintain uninterrupted access to signals:\n` +
            `🚀 <b>PRO:</b> $${config.subscriptionPriceProUsd} USDC / ${config.subscriptionDurationDays}d\n` +
            `👑 <b>ELITE:</b> $${config.subscriptionPriceEliteUsd} USDC / ${config.subscriptionDurationDays}d`,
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
}

export const subscriptionLifecycleCron = new SubscriptionLifecycleCron();
