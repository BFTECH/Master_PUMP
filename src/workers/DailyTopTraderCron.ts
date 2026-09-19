import cron from 'node-cron';
import { Telegram, Markup } from 'telegraf';
import FomoIdentity from '../models/FomoIdentity';
import { selectQualifiedTopTraders } from '../engines/smartMoney/liveReputation';
import { getSystemConfig } from '../models/SystemConfig';
import { config } from '../shared/config';
import { logger } from '../shared/logger';

/** Bot that grants VIP/PRO access — the free channel's upgrade path. */
export const PRO_UPGRADE_URL = 'https://t.me/Pump22_bot';

/**
 * Suffix appended to the daily post in the public FREE channel: the invitation to
 * the PRO channel. The daily message itself is the same in both channels; the
 * free copy adds the explicit upgrade path (the free channel is the funnel).
 */
export function buildFreeChannelInvite(): string {
  return (
    `\n\n━━━━━━━━━━━━━━━━━━━━\n` +
    `🔒 <b>WANT THE COMPLETE FEED?</b>\n` +
    `This is the public channel. PRO members get every signal class — and this daily Top Trader call — the moment it fires, plus the full real-time radar (PRO $99/wk · ELITE $500/wk).\n` +
    `👉 <b>Join PRO:</b> @Pump22_bot`
  );
}

export class DailyTopTraderCron {
  private isRunning = false;
  private telegramClient: Telegram | null = null;

  constructor() {
    if (config.telegramToken) {
      this.telegramClient = new Telegram(config.telegramToken);
    } else {
      logger.warn('[DAILY_TOP_TRADER] TELEGRAM_TOKEN is missing. Report cannot be sent.');
    }
  }

  public start() {
    // Programar diariamente a la 1:00 PM hora de Venezuela (America/Caracas / UTC-4)
    cron.schedule(
      '0 13 * * *',
      async () => {
        if (this.isRunning) return;
        this.isRunning = true;

        try {
          await this.sendTopTraderRecommendation();
        } catch (error: any) {
          logger.error('[DAILY_TOP_TRADER] Error sending daily top trader recommendation:', error.message);
        } finally {
          this.isRunning = false;
        }
      },
      {
        timezone: 'America/Caracas',
      }
    );

    logger.info('[DAILY_TOP_TRADER] Daily Top Trader Cron initialized (runs daily at 1:00 PM VET / America/Caracas).');
  }

  public async sendTopTraderRecommendation(): Promise<void> {
    const sysConfig = await getSystemConfig();
    const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

    if (!channelId || !this.telegramClient) {
      logger.warn('[DAILY_TOP_TRADER] Telegram credentials or channel ID missing. Skipping.');
      return;
    }

    logger.info('[DAILY_TOP_TRADER] Querying real #1 Top Trader (honest live criterion: >= 4 live wins, 0 live losses, ~100% live WR + data guard)...');

    // 1. Obtener el #1 real con el MISMO criterio honesto de las demás listas
    //    (identidad activa + métrica live + guardia de datos).
    const activeIdentities = await FomoIdentity.find({ isActive: true }).select('handle').lean();
    const identityHandles = new Set(
      activeIdentities.map((id: any) => String(id.handle).toLowerCase().replace(/^@+/, '').trim())
    );
    const topTraders = await selectQualifiedTopTraders(identityHandles, 1);
    const topTrader = topTraders[0];

    if (!topTrader) {
      logger.warn('[DAILY_TOP_TRADER] No qualified Top Trader found (live criterion: >= 4 live wins, 0 live losses, ~100% live WR, coverage >= 30%). Skipping daily message.');
      return;
    }

    const handle = topTrader.handle;
    const wins = topTrader.wins;
    const losses = topTrader.losses;
    const winRate = (topTrader.winRate * 100).toFixed(1) + '%';
    const reputation = topTrader.reputation === 'ELITE' ? 'ELITE 🧠' : (topTrader.reputation || 'N/A');
    const walletAddress = topTrader.walletAddress || 'N/A';

    // Date formatting (UTC)
    const dateStr = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    }).format(new Date());

    // 2. Build HTML message
    let msg = `👑 <b>ELITE TOP TRADER #1: <a href="https://fomo.family/profile/${handle}">@${handle}</a></b>\n`;
    msg += `🗓️ <i>${dateStr} • 17:00 UTC</i>\n`;
    msg += `━━━━━━━━━━━━━━\n\n`;

    msg += `📊 <b>VERIFIED STATS (Live ROI):</b>\n`;
    msg += `• <b>Win Rate:</b> ${winRate}\n`;
    msg += `• <b>Record:</b> ${wins} Wins / ${losses} Losses\n`;
    msg += `• <b>Reputation:</b> ${reputation}\n\n`;

    msg += `🔑 <b>WALLET FOR COPY TRADING:</b>\n`;
    msg += `• ⚡ <b>Wallet (FOMO):</b>\n`;
    msg += `<code>${walletAddress}</code>\n\n`;

    msg += `━━━━━━━━━━━━━━\n`;
    msg += `🤖 <i>Master PUMP Bot • VIP Copy Trading</i>`;

    logger.info(`[DAILY_TOP_TRADER] #1 Top Trader: @${handle} (${wins}W/${losses}L) — sending to ${channelId}`);

    await this.telegramClient.sendMessage(channelId, msg, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: false }
    });

    // Mirror the same call to the public FREE channel, with the PRO invitation
    // appended. Same alpha in both; the free copy is the funnel.
    const freeChatId = config.fomoFreeChatId;
    if (freeChatId && freeChatId !== channelId) {
      await this.telegramClient
        .sendMessage(freeChatId, msg + buildFreeChannelInvite(), {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: false },
          reply_markup: Markup.inlineKeyboard([
            [Markup.button.url('⭐ Join PRO — full feed (from $99/wk)', PRO_UPGRADE_URL)],
          ]).reply_markup
        })
        .catch((err: any) => {
          // A failed FREE mirror must not mark the whole run as failed.
          logger.warn(`[DAILY_TOP_TRADER] Error sending to free channel: ${err.message}`);
        });
    }

    logger.info(
      `[DAILY_TOP_TRADER] Top trader recommendation sent to ${channelId}` +
      ` (and free channel ${freeChatId || 'none'}).`
    );
  }
}

export const dailyTopTraderCron = new DailyTopTraderCron();
