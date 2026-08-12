import { Telegraf, Markup } from 'telegraf';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';
import { txDeduplicator } from './TransactionDeduplicator';
import { fomoWalletMonitor } from './FomoWalletMonitor';
import { signalSourceGate } from './SignalSourceGate';
import { FomoBuyEvent } from './types';

class FomoAlertService {
  private bot: Telegraf | null = null;

  public init(): void {
    if (!config.telegramToken) {
      logger.warn('[FOMO_ALERT] No TELEGRAM_TOKEN configured. Alerts disabled.');
      return;
    }
    this.bot = new Telegraf(config.telegramToken);
    logger.info('[FOMO_ALERT] Telegram bot initialized for FOMO alerts');
  }

  /**
   * Send a FOMO BUY alert. Deduplication is handled upstream by
   * TransactionDeduplicator (Redis + memory).
   */
  public async sendAlert(event: FomoBuyEvent): Promise<void> {
    if (await txDeduplicator.isDuplicate(event.signature + '_alert')) return;
    await txDeduplicator.markProcessed(event.signature + '_alert');

    const chatId = config.pulseAlertChatId;
    if (!chatId) {
      logger.warn('[FOMO_ALERT] No PULSE_ALERT_CHAT_ID configured.');
      return;
    }

    // ─── SIGNAL SOURCE GATE: check FOMO ONLY / SINGLE ELITE mode ──────
    const gateResult = await signalSourceGate.evaluate(event.wallet, 'fomo_buy');
    if (!gateResult.allowed) {
      logger.info(
        `[FOMO_ALERT] BLOCKED by gate: ${event.handle} → ${event.tokenMint} ` +
        `(reason: ${gateResult.reason})`
      );
      return;
    }

    // Determine alert level
    // SINGLE ELITE / SINGLE HANDLE modes: highlight the alert
    const isSingleEliteMode = gateResult.mode === 'single_elite';
    const isSingleHandleMode = gateResult.mode === 'single_handle';
    const isEliteWallet = event.tiers.includes('SMART_MONEY') || event.tiers.includes('TOP_10');

    const isSmartMoney = (
      (event.tiers.includes('SMART_MONEY') && event.tiers.includes('VERIFIED'))
      || (isSingleEliteMode && isEliteWallet)
    );

    const title = isSingleHandleMode
      ? '👤 <b>SINGLE HANDLE ENTRY</b>'
      : (isSingleEliteMode ? '🟢 <b>SINGLE ELITE ENTRY</b>' : '🔥 <b>FOMO SMART MONEY ENTRY</b>');

    const message = (isSmartMoney || isSingleHandleMode)
      ? this.formatSmartMoneyAlert(event, title)
      : this.formatBuyAlert(event);

    const label = isSingleHandleMode
      ? '👤 SINGLE HANDLE ENTRY'
      : (isSmartMoney
          ? (isSingleEliteMode ? '🟢 SINGLE ELITE ENTRY' : 'FOMO SMART MONEY ENTRY')
          : 'FOMO BUY');

    try {
      if (this.bot) {
        const keyboard = Markup.inlineKeyboard([
          [Markup.button.url('👻 COMPRAR', `https://phantom.app/ul/v1/swap/?buy=solana%3A101%2Faddress%3A${event.tokenMint}`)],
          [Markup.button.url('📊 DexScreener', `https://dexscreener.com/solana/${event.tokenMint}`)],
        ]);
        await this.bot.telegram.sendMessage(chatId, message, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: false },
          reply_markup: keyboard.reply_markup,
        });
      } else {
        logger.info(`[FOMO_ALERT] (no bot) ${label}: ${event.handle} BUY ${event.tokenMint}`);
      }

      logger.info(
        `[FOMO_ALERT] ${label}: ${event.handle} → ${event.tokenMint} ` +
        `(latency: ${event.detectionLatencyMs}ms)`
      );
      fomoWalletMonitor.incrementAlertsSent();
    } catch (err: any) {
      logger.error(`[FOMO_ALERT] Failed to send: ${err.message}`);
    }
  }

  // ─── Nivel 2: 🔥 FOMO SMART MONEY ENTRY ──────────────────────────────

  private formatSmartMoneyAlert(event: FomoBuyEvent, title: string = '🔥 <b>FOMO SMART MONEY ENTRY</b>'): string {
    const solscanTx = `https://solscan.io/tx/${event.signature}`;
    const dexToken = `https://dexscreener.com/solana/${event.tokenMint}`;

    const spentSol = event.baseAmount
      ? `${event.baseAmount.toFixed(2)} SOL`
      : 'N/A';

    const tokenAmountStr = event.tokenAmount
      ? event.tokenAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })
      : 'N/A';

    const mcStr = event.marketCap
      ? event.marketCap >= 1_000_000
        ? `$${(event.marketCap / 1_000_000).toFixed(1)}M`
        : `$${(event.marketCap / 1_000).toFixed(1)}K`
      : 'N/A';

    const latencyStr = event.detectionLatencyMs
      ? `${(event.detectionLatencyMs / 1000).toFixed(1)}s`
      : 'N/A';

    const rankLine = event.fomoRank
      ? `\n🏆 <b>FOMO Rank:</b> #${event.fomoRank}`
      : '';

    const repLine = event.tiers.includes('SMART_MONEY')
      ? '\n🧠 <b>Reputation:</b> ELITE/TRUSTED'
      : '';

    return `
${title}

👤 <b>@${event.handle}</b>${rankLine}${repLine}

🟢 <b>BUY</b>
Token: <a href="${dexToken}">$${event.tokenSymbol || '???'}</a>
MC: ${mcStr}

💰 <b>Spent:</b> ${spentSol}
📦 <b>Tokens:</b> ${tokenAmountStr}

⚡ <b>Detected:</b> ${latencyStr}

🔗 <a href="${solscanTx}">View Transaction</a>

<code>${event.wallet}</code>
`.trim();
  }

  // ─── Nivel 1: FOMO BUY (verified but no Smart Money) ──────────────────

  private formatBuyAlert(event: FomoBuyEvent): string {
    const solscanTx = `https://solscan.io/tx/${event.signature}`;
    const dexToken = `https://dexscreener.com/solana/${event.tokenMint}`;

    const spentSol = event.baseAmount
      ? `${event.baseAmount.toFixed(2)} SOL`
      : 'N/A';

    const tokenAmountStr = event.tokenAmount
      ? event.tokenAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })
      : 'N/A';

    const mcStr = event.marketCap
      ? event.marketCap >= 1_000_000
        ? `$${(event.marketCap / 1_000_000).toFixed(1)}M`
        : `$${(event.marketCap / 1_000).toFixed(1)}K`
      : 'N/A';

    const latencyStr = event.detectionLatencyMs
      ? `${(event.detectionLatencyMs / 1000).toFixed(1)}s`
      : 'N/A';

    const tierStr = event.tiers.join(' · ');

    return `
👤 <b>FOMO BUY</b>

<b>@${event.handle}</b>
💎 <b>Tier:</b> ${tierStr}

🟢 <b>BUY</b>
Token: <a href="${dexToken}">$${event.tokenSymbol || '???'}</a>
MC: ${mcStr}

💰 <b>Spent:</b> ${spentSol}
📦 <b>Tokens:</b> ${tokenAmountStr}

⏱ <b>Detected:</b> ${latencyStr}

🔗 <a href="${solscanTx}">View Transaction</a>

<code>${event.wallet}</code>
`.trim();
  }

  public cleanDedupSet(): void {
    // Handled by TransactionDeduplicator
  }
}

export const fomoAlertService = new FomoAlertService();
