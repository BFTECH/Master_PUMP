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
    // Se ejecuta cada 2 minutos (bajo consumo, streaming por lotes pequeños)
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
   * Ejecuta una pasada completa de validación del ciclo de vida.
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
   * 1. Transición: Trial vencido -> Período de gracia (2 horas)
   */
  private async processTrialExpirations(): Promise<void> {
    if (!this.bot) return;
    const now = new Date();

    // Consulta con límite pequeño para preservar RAM
    const expiredTrials = await Subscriber.find({
      status: 'trial',
      trialEndsAt: { $lte: now },
    })
      .limit(20)
      .exec();

    for (const sub of expiredTrials) {
      try {
        const graceEnd = new Date(now.getTime() + config.gracePeriodHours * 3600 * 1000);
        sub.status = 'grace_period';
        sub.gracePeriodStartedAt = now;
        sub.gracePeriodEndsAt = graceEnd;
        sub.gracePeriodNotified = true;
        await sub.save();

        logger.info(`[SUBSCRIPTION] Trial expired for telegramId=${sub.telegramId}. Grace period started.`);

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `🔴 <b>TU PRUEBA GRATUITA TERMINÓ</b>\n\n` +
            `Tu acceso al grupo de señales todavía está protegido durante <b>${config.gracePeriodHours} horas</b>.\n\n` +
            `Para continuar recibiendo señales sin interrupción:\n` +
            `💎 <b>FOMO Radar PRO</b>\n` +
            `200 USDC / 30 días\n\n` +
            `⏱ <b>Tiempo restante:</b> 1h 59m\n\n` +
            `<i>Si no se registra tu pago antes de las próximas 2 horas, serás retirado automáticamente del grupo.</i>`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 Pagar Ahora', 'sub:pay_options')],
              [Markup.button.callback('📊 Mi Cuenta', 'sub:my_status')],
            ]).reply_markup,
          }
        );
      } catch (err: any) {
        logger.warn(`[SUBSCRIPTION_CRON] Failed to notify grace period for ${sub.telegramId}: ${err?.message}`);
      }
    }
  }

  /**
   * 2. Recordatorios de prueba (6h, 1h, 30m)
   */
  private async processTrialReminders(): Promise<void> {
    if (!this.bot) return;
    const now = Date.now();

    // Recordatorio 6h
    const threshold6h = new Date(now + config.trialReminder1Hours * 3600 * 1000);
    const subs6h = await Subscriber.find({
      status: 'trial',
      trialEndsAt: { $lte: threshold6h, $gt: new Date(now + 2 * 3600 * 1000) },
      'trialReminders.reminder6hSent': { $ne: true },
    })
      .limit(20)
      .exec();

    for (const sub of subs6h) {
      try {
        sub.trialReminders.reminder6hSent = true;
        await sub.save();

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `⏳ <b>Tu prueba termina en aproximadamente 6 horas.</b>\n\n` +
            `Si quieres continuar disfrutando del acceso exclusivo a FOMO Radar:\n\n` +
            `💎 <b>200 USDC / 30 días</b>`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 Continuar / Renovar', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }

    // Recordatorio 1h
    const threshold1h = new Date(now + config.trialReminder2Hours * 3600 * 1000);
    const subs1h = await Subscriber.find({
      status: 'trial',
      trialEndsAt: { $lte: threshold1h, $gt: new Date(now + 35 * 60 * 1000) },
      'trialReminders.reminder1hSent': { $ne: true },
    })
      .limit(20)
      .exec();

    for (const sub of subs1h) {
      try {
        sub.trialReminders.reminder1hSent = true;
        await sub.save();

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `⏳ <b>Tu prueba termina en aproximadamente 1 hora.</b>\n\n` +
            `Asegura tu lugar en el canal VIP antes de que expire tu acceso:\n\n` +
            `💎 <b>200 USDC / 30 días</b>`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 Continuar', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }

    // Recordatorio 30m
    const threshold30m = new Date(now + config.trialReminder3Minutes * 60 * 1000);
    const subs30m = await Subscriber.find({
      status: 'trial',
      trialEndsAt: { $lte: threshold30m, $gt: new Date(now) },
      'trialReminders.reminder30mSent': { $ne: true },
    })
      .limit(20)
      .exec();

    for (const sub of subs30m) {
      try {
        sub.trialReminders.reminder30mSent = true;
        await sub.save();

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `⚠️ <b>Tu prueba termina en 30 minutos.</b>\n\n` +
            `Después tendrás 2 horas adicionales para renovar antes de que se revoque el acceso.\n\n` +
            `💎 <b>FOMO Radar PRO</b>\n` +
            `200 USDC / 30 días`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('🚀 Renovar Acceso', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }
  }

  /**
   * 3. Expulsión tras vencimiento de las 2 horas de gracia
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

    for (const sub of expiredGrace) {
      try {
        logger.info(`[SUBSCRIPTION] Grace period expired for telegramId=${sub.telegramId}. Performing soft-kick.`);

        // Soft-kick de Telegram (ban seguido inmediatamente de unban)
        await InviteService.softKickMember(this.bot, sub.telegramId);

        sub.status = 'kicked';
        sub.kickedNotified = true;
        await sub.save();

        // Mensaje comercial sin lenguaje punitivo
        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `🔴 <b>Tu acceso a FOMO Radar ha expirado.</b>\n\n` +
            `El período de gracia de 2 horas ha concluido sin confirmación de pago.\n\n` +
            `Puedes reactivar tu membresía en cualquier momento. Al realizar el pago, se te enviará automáticamente un nuevo enlace para unirte nuevamente al grupo de señales.\n\n` +
            `💎 <b>FOMO Radar PRO</b>\n` +
            `200 USDC / 30 días`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('💳 Reactivar Acceso', 'sub:pay_options')],
              [Markup.button.callback('❓ Soporte', 'sub:help')],
            ]).reply_markup,
          }
        );
      } catch (err: any) {
        logger.warn(`[SUBSCRIPTION_CRON] Soft-kick execution failed for ${sub.telegramId}: ${err?.message}`);
      }
    }
  }

  /**
   * 4. Recordatorio de renovación de membresías activas (48 horas antes)
   */
  private async processRenewalReminders(): Promise<void> {
    if (!this.bot) return;
    const now = Date.now();
    const threshold48h = new Date(now + config.subscriptionRenewalReminderHours * 3600 * 1000);

    const subsToRemind = await Subscriber.find({
      status: 'active',
      subscriptionExpiresAt: { $lte: threshold48h, $gt: new Date(now) },
      renewalReminderSent: { $ne: true },
    })
      .limit(20)
      .exec();

    for (const sub of subsToRemind) {
      try {
        sub.renewalReminderSent = true;
        await sub.save();

        await this.bot.telegram.sendMessage(
          sub.telegramId,
          `⏳ <b>Tu membresía FOMO Radar vence en menos de 48 horas.</b>\n\n` +
            `Puedes renovarla anticipadamente sin perder los días restantes (se acumulan):\n\n` +
            `💎 <b>200 USDC / 30 días</b>`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('🔄 Renovar Ahora', 'sub:pay_options')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }
  }

  /**
   * 5. Membresías activas que expiraron -> Transición a período de gracia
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
          `⚠️ <b>TU MEMBRESÍA HA EXPIRADO</b>\n\n` +
            `Tu acceso todavía está activo durante <b>${config.gracePeriodHours} horas</b> de gracia.\n\n` +
            `Renueva tu membresía para no perder acceso a las señales:\n` +
            `💎 <b>200 USDC / 30 días</b>`,
          {
            parse_mode: 'HTML',
            reply_markup: Markup.inlineKeyboard([
              [Markup.button.callback('🔄 Renovar Membresía', 'sub:pay_options')],
              [Markup.button.callback('📊 Mi Cuenta', 'sub:my_status')],
            ]).reply_markup,
          }
        );
      } catch (e) {}
    }
  }
}

export const subscriptionLifecycleCron = new SubscriptionLifecycleCron();
