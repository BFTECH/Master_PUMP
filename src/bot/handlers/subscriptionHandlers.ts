import { Context, Markup, Telegraf } from 'telegraf';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';
import { SubscriptionService } from '../../services/subscription/SubscriptionService';
import { PaymentQuoteService } from '../../services/subscription/PaymentQuoteService';
import { PaymentVerificationService } from '../../services/subscription/PaymentVerificationService';
import { InviteService } from '../../services/subscription/InviteService';
import Subscriber from '../../models/Subscriber';

// In-memory session tracking for users submitting transaction signatures (TTL 10 min)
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
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery().catch(() => {});
    }

    const subscriber = await SubscriptionService.getOrCreateSubscriber(telegramId, username, firstName);

    // Case A: Active subscriber or existing trial / grace period
    if (subscriber.status === 'active' || subscriber.status === 'trial' || subscriber.status === 'grace_period') {
      const statusData = SubscriptionService.formatAccountStatus(subscriber);
      if (ctx.callbackQuery) {
        await ctx.editMessageText(statusData.body, {
          parse_mode: 'HTML',
          ...statusData.keyboard,
        }).catch(() => ctx.reply(statusData.body, { parse_mode: 'HTML', ...statusData.keyboard }));
      } else {
        await ctx.reply(statusData.body, {
          parse_mode: 'HTML',
          ...statusData.keyboard,
        });
      }
      return;
    }

    // Case B: User already used their trial and was kicked or expired
    if (subscriber.status === 'kicked' || subscriber.status === 'expired' || subscriber.trialStartedAt) {
      const statusData = SubscriptionService.formatAccountStatus(subscriber);
      if (ctx.callbackQuery) {
        await ctx.editMessageText(statusData.body, {
          parse_mode: 'HTML',
          ...statusData.keyboard,
        }).catch(() => ctx.reply(statusData.body, { parse_mode: 'HTML', ...statusData.keyboard }));
      } else {
        await ctx.reply(statusData.body, {
          parse_mode: 'HTML',
          ...statusData.keyboard,
        });
      }
      return;
    }

    // Case C: NEW user — Welcome message & 24h trial invitation
    let inviteUrl = subscriber.lastInviteLink;
    if (!inviteUrl) {
      inviteUrl = (await InviteService.createIndividualInviteLink(ctx.telegram as any, telegramId, 'trial')) || '';
      if (inviteUrl) {
        subscriber.lastInviteLink = inviteUrl;
        await subscriber.save();
      }
    }

    const welcomeText =
      `🚀 <b>Welcome to FOMO Radar</b>\n\n` +
      `Private access to Solana FOMO & Smart Money signals.\n\n` +
      `🎁 <b>Your free trial includes:</b>\n\n` +
      `• 24 hours of full access\n` +
      `• VIP private signals group\n` +
      `• Real-time alerts\n` +
      `• No commitment\n\n` +
      `<i>Your trial will begin automatically when you join the group.</i>`;

    const buttons: any[] = [];
    if (inviteUrl) {
      buttons.push([Markup.button.url('🚀 ENTER THE GROUP', inviteUrl)]);
    }
    buttons.push([
      Markup.button.callback('✅ I already joined', 'sub:check_joined'),
      Markup.button.callback('📊 My Account', 'sub:my_status'),
    ]);
    buttons.push([
      Markup.button.callback('💳 View Payment Options', 'sub:pay_options'),
      Markup.button.callback('❓ Help & Support', 'sub:help'),
    ]);

    if (ctx.callbackQuery) {
      await ctx.editMessageText(welcomeText, {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
      }).catch(() => ctx.reply(welcomeText, {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
      }));
    } else {
      await ctx.reply(welcomeText, {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard(buttons).reply_markup,
      });
    }
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error in /start for ${telegramId}: ${err?.message || err}`);
    await ctx.reply('⚠️ An error occurred while processing your request. Please try again with /start.');
  }
}

export async function handlePublicStatus(ctx: Context) {
  if (!ctx.from) return;
  const telegramId = ctx.from.id;

  try {
    const subscriber = await SubscriptionService.getOrCreateSubscriber(telegramId, ctx.from.username, ctx.from.first_name);

    // If pending, check if user joined the group
    if (subscriber.status === 'pending' && !subscriber.trialStartedAt) {
      const isMember = await InviteService.isGroupMember(ctx.telegram as any, telegramId);
      if (isMember) {
        await SubscriptionService.activateTrial(telegramId, ctx.telegram as any);
        subscriber.status = 'trial';
      }
    }

    const statusData = SubscriptionService.formatAccountStatus(subscriber);
    let body = statusData.body;
    let keyboard = statusData.keyboard;

    // Punto 7: Comprobar estado en vivo de Telegram (Telegram como fuente de verdad)
    if (subscriber.status === 'active') {
      const isMember = await InviteService.isGroupMember(ctx.telegram as any, telegramId);
      if (!isMember) {
        body += `\n\n⚠️ <i>Notice: You are not currently detected inside the VIP signals group. Tap below to generate a new entry link without extra charge.</i>`;
        keyboard = Markup.inlineKeyboard([
          [Markup.button.callback('🔗 Re-enter VIP Group', 'sub:reenter_group')],
          [Markup.button.callback('🔄 Renew Membership', 'sub:pay_options')],
          [Markup.button.callback('❓ Support', 'sub:help')],
        ]);
      }
    }

    if (ctx.callbackQuery) {
      await ctx.editMessageText(body, {
        parse_mode: 'HTML',
        ...keyboard,
      });
      await ctx.answerCbQuery().catch(() => {});
    } else {
      await ctx.reply(body, {
        parse_mode: 'HTML',
        ...keyboard,
      });
    }
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error in /status for ${telegramId}: ${err?.message}`);
    if (ctx.callbackQuery) await ctx.answerCbQuery('Error loading account status.').catch(() => {});
  }
}

export async function handlePayOptions(ctx: Context) {
  const text =
    `💎 <b>FOMO RADAR PRO VIP</b>\n\n` +
    `<b>Weekly Price:</b> $${config.subscriptionPriceUsd} USD / ${config.subscriptionDurationDays} days\n` +
    `Full real-time access to Super Moons, Smart Money, Alphas & VIP Signals.\n\n` +
    `🎁 <b>Referral Program:</b>\n` +
    `• Earn <b>20% recurring commission</b> ($100 USD/week) for every active VIP trader you invite.\n` +
    `• Bring <b>5 active referrals</b> and get your own VIP Pass <b>100% FREE</b>!\n\n` +
    `Select your payment method:`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('💵 USDC (Solana)', 'sub:pay_usdc'), Markup.button.callback('◎ SOL (Solana)', 'sub:pay_sol')],
    [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('📊 My Account', 'sub:my_status')],
    [Markup.button.callback('❓ Help & Support', 'sub:help')],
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
      `💵 <b>PAY WITH USDC</b>\n\n` +
      `<b>Amount:</b>\n` +
      `<code>${quote.requiredAmountFormatted}</code>\n\n` +
      `<b>Network:</b>\n` +
      `Solana (SPL Token)\n\n` +
      `<b>Treasury Wallet:</b>\n` +
      `<code>${quote.treasuryWallet}</code>\n\n` +
      `💡 <i>Tip: Tap the address or amount above to copy it with one click.</i>\n\n` +
      `Send exactly <b>${quote.requiredAmount} USDC</b> to the address above.\n\n` +
      `<i>📱 On mobile: Tap "Pay with Phantom App" below.\n` +
      `💻 On desktop: Copy the address, send from your Phantom extension, and paste the transaction signature (TX hash) here.</i>`;

    const buttons: any[] = [];
    if (quote.phantomDeepLink) {
      buttons.push([
        Markup.button.url('📱 Pay with Phantom App (Mobile)', quote.phantomDeepLink),
        Markup.button.callback('📷 Show QR Code', 'sub:qr_usdc'),
      ]);
    } else {
      buttons.push([Markup.button.callback('📷 Show QR Code', 'sub:qr_usdc')]);
    }
    buttons.push([Markup.button.callback('✅ I ALREADY PAID', 'sub:prompt_tx_usdc')]);
    buttons.push([
      Markup.button.callback('🏠 Home', 'sub:home'),
      Markup.button.callback('⬅️ Payment Options', 'sub:pay_options'),
    ]);
    buttons.push([Markup.button.callback('❓ Help & Support', 'sub:help')]);

    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup }).catch(() => {});
      await ctx.answerCbQuery().catch(() => {});
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup });
    }
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error generating USDC quote: ${err?.message}`);
    if (ctx.callbackQuery) await ctx.answerCbQuery('Error generating USDC quote.').catch(() => {});
  }
}

export async function handlePaySol(ctx: Context) {
  if (!ctx.from) return;
  const telegramId = ctx.from.id;

  try {
    const quote = PaymentQuoteService.getQuote('SOL', telegramId);
    userTxSessions.set(telegramId, { awaitingTx: true, methodId: 'SOL', createdAt: Date.now() });

    const text =
      `◎ <b>PAY WITH SOL</b>\n\n` +
      `<b>Estimated amount:</b>\n` +
      `<code>${quote.requiredAmountFormatted}</code>\n\n` +
      `<b>Value:</b>\n` +
      `≈ $${quote.targetPriceUsd} USD\n\n` +
      `<b>Network:</b>\n` +
      `Solana\n\n` +
      `<b>Treasury Wallet:</b>\n` +
      `<code>${quote.treasuryWallet}</code>\n\n` +
      `💡 <i>Tip: Tap the address or amount above to copy it with one click.</i>\n\n` +
      `⚠️ <i>Amount calculated using live price ($${quote.priceUsd.toFixed(2)} USD/SOL) with a 2% tolerance.\n` +
      `Quote valid for 10 minutes.</i>\n\n` +
      `<i>📱 On mobile: Tap "Pay with Phantom App" below.\n` +
      `💻 On desktop: Copy the address, send from your Phantom extension, and paste the transaction signature (TX hash) here.</i>`;

    const buttons: any[] = [];
    if (quote.phantomDeepLink) {
      buttons.push([
        Markup.button.url('📱 Pay with Phantom App (Mobile)', quote.phantomDeepLink),
        Markup.button.callback('📷 Show QR Code', 'sub:qr_sol'),
      ]);
    } else {
      buttons.push([Markup.button.callback('📷 Show QR Code', 'sub:qr_sol')]);
    }
    buttons.push([Markup.button.callback('✅ I ALREADY PAID', 'sub:prompt_tx_sol')]);
    buttons.push([
      Markup.button.callback('🏠 Home', 'sub:home'),
      Markup.button.callback('⬅️ Payment Options', 'sub:pay_options'),
    ]);
    buttons.push([Markup.button.callback('❓ Help & Support', 'sub:help')]);

    if (ctx.callbackQuery) {
      await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup }).catch(() => {});
      await ctx.answerCbQuery().catch(() => {});
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons).reply_markup });
    }
  } catch (err: any) {
    logger.error(`[SUBSCRIPTION_HANDLER] Error generating SOL quote: ${err?.message}`);
    if (ctx.callbackQuery) await ctx.answerCbQuery('Error generating SOL quote.').catch(() => {});
  }
}

export async function handlePromptTx(ctx: Context, method: 'USDC' | 'SOL') {
  if (!ctx.from) return;
  userTxSessions.set(ctx.from.id, { awaitingTx: true, methodId: method, createdAt: Date.now() });

  const text =
    `✍️ <b>SEND YOUR TRANSACTION SIGNATURE</b>\n\n` +
    `Please paste the transaction signature / hash of your transfer on Solana in the chat.\n\n` +
    `<i>Example: 4uQeV8j4...</i>\n\n` +
    `Our system will verify the transaction directly on-chain in seconds.`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('⬅️ Cancel', 'sub:pay_options')],
    [Markup.button.callback('❓ Help & Support', 'sub:help')],
  ]);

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

  // Check if matches Solana base58 signature pattern (typical length 64-100 chars)
  const isBase58Signature = /^[1-9A-HJ-NP-za-km-z]{64,100}$/.test(text);

  if (!isBase58Signature && !isAwaitingTx(telegramId)) {
    return false; // Not intended for this handler
  }

  if (!isBase58Signature && isAwaitingTx(telegramId)) {
    await ctx.reply(
      `⚠️ The text sent does not look like a valid Solana transaction signature.\n\n` +
        `Make sure to copy the full signature (87-88 character TX Hash).`,
      {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('💳 View Payment Wallets', 'sub:pay_options')],
          [Markup.button.callback('❓ Help', 'sub:help')],
        ]).reply_markup,
      }
    );
    return true;
  }

  // Notify user that on-chain verification has started
  const statusMsg = await ctx.reply(
    `🔄 <b>Verifying your payment...</b>\n\n` +
      `We are checking the transaction directly on Solana. Please wait a few seconds...`,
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

      // Clear session
      userTxSessions.delete(telegramId);

      const expDateStr = subscriber.subscriptionExpiresAt
        ? subscriber.subscriptionExpiresAt.toLocaleDateString('en-US', { timeZone: 'UTC' })
        : '30 days';

      let successText =
        `🎉 <b>PAYMENT CONFIRMED!</b>\n\n` +
        `Your <b>FOMO Radar PRO</b> membership is now active.\n\n` +
        `📅 <b>Duration:</b> 30 days\n` +
        `📅 <b>Expires:</b> ${expDateStr} UTC\n\n` +
        `🚀 Your access to the VIP signals group is ready.`;

      const buttons: any[] = [];
      if (newInviteLink) {
        buttons.push([Markup.button.url('🚀 ENTER VIP GROUP', newInviteLink)]);
      }
      buttons.push([Markup.button.callback('📊 My Account', 'sub:my_status')]);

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
        `⚠️ <b>Payment verification failed.</b>\n\n` +
        `<b>Reason:</b>\n` +
        `${verification.errorMessage || 'Invalid or insufficient transaction.'}\n\n` +
        `<b>Possible causes:</b>\n` +
        `• Transaction is not confirmed yet on-chain.\n` +
        `• Transferred amount is less than $${config.subscriptionPriceUsd} USD.\n` +
        `• Destination wallet does not match official treasury.\n` +
        `• Transaction was already used.\n\n` +
        `<i>If you just sent the payment, wait 15 seconds for confirmation and try again.</i>`;

      const buttons = [
        [Markup.button.callback('🔄 Try Again', 'sub:prompt_tx_usdc')],
        [Markup.button.callback('💳 View Payment Details', 'sub:pay_options')],
        [Markup.button.callback('💬 Support', 'sub:help')],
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
      `⚠️ An error occurred while verifying. Please try again or contact support.`,
      {
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('🔄 Retry', 'sub:pay_options')],
          [Markup.button.callback('💬 Support', 'sub:help')],
        ]).reply_markup,
      }
    );
  }

  return true;
}

export async function handlePublicHelp(ctx: Context) {
  const helpText =
    `❓ <b>FREQUENTLY ASKED QUESTIONS (FAQ)</b>\n\n` +
    `<b>How does the free trial work?</b>\n` +
    `You get 24 hours of full access to the signals group starting from the moment you join.\n\n` +
    `<b>How much does the subscription cost?</b>\n` +
    `$${config.subscriptionPriceUsd} USD per week (${config.subscriptionDurationDays} days) of continuous VIP access to all FOMO Radar signals.\n\n` +
    `<b>Do you offer a referral program?</b>\n` +
    `Yes! You earn 20% recurring commission ($100 USD/week) for each active trader who subscribes with your referral link, or invite 5 traders to get your own VIP access 100% FREE.\n\n` +
    `<b>Is there a free channel?</b>\n` +
    `Yes! Join <a href="https://t.me/fomoradar_free">@fomoradar_free</a> to receive real-time ⚡ FOMO and 👥 CONVERGENCE signals so you can test our execution speed without risk. Super Moons & Smart Money Alphas remain strictly VIP.\n\n` +
    `<b>Which tokens are accepted?</b>\n` +
    `We accept USDC (SPL Token on Solana) and native SOL.\n\n` +
    `<b>How do I pay using my mobile phone?</b>\n` +
    `• Tap <b>"Pay with Phantom App"</b> from your phone to open Phantom directly.\n` +
    `• Or tap the Treasury Wallet address to copy it, open your Phantom/Solflare app, send the exact amount, and paste the transaction signature (TX hash) here.\n\n` +
    `<b>How do I pay from a desktop computer / browser extension?</b>\n` +
    `Click the Treasury Wallet address on screen (it copies to your clipboard with one click). Open your Phantom extension in Chrome/Brave, select Send, paste the address, enter the amount, and confirm the transfer.\n\n` +
    `<b>Can I pay by scanning a QR Code?</b>\n` +
    `Yes! In the payment screen, tap <b>"📷 Show QR Code"</b>. Then open Phantom on your phone, tap the QR scanner icon, point your camera at the screen, and approve the transfer in seconds.\n\n` +
    `<b>Where do I find my Transaction Signature (TX Hash)?</b>\n` +
    `In your Phantom or Solflare wallet app:\n` +
    `1. Go to the <b>Activity</b> tab (lightning/clock icon).\n` +
    `2. Click on the transfer you just made.\n` +
    `3. Tap or copy the <b>Signature</b>.\n` +
    `4. Paste it into this bot chat to activate your access instantly.\n\n` +
    `<b>How long does activation take?</b>\n` +
    `Activation is instant (typically 3 to 10 seconds) once your transaction signature is verified on Solana.\n\n` +
    `<b>Do I lose days if I renew early?</b>\n` +
    `No, ${config.subscriptionDurationDays} days are appended to your current expiration date.\n\n` +
    `<b>What happens when the 24 hours end?</b>\n` +
    `You get a 2-hour grace period to renew before being automatically removed.`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🏠 Home', 'sub:home'), Markup.button.callback('📊 My Account', 'sub:my_status')],
    [Markup.button.callback('💳 View Payment Options', 'sub:pay_options')],
  ]);

  if (ctx.callbackQuery) {
    await ctx.editMessageText(helpText, { parse_mode: 'HTML', ...keyboard }).catch(() => {});
    await ctx.answerCbQuery().catch(() => {});
  } else {
    await ctx.reply(helpText, { parse_mode: 'HTML', ...keyboard });
  }
}

/**
 * Registers all subscription handlers on the Telegraf instance.
 */
export function registerSubscriptionHandlers(bot: Telegraf) {
  // Navigation callbacks
  bot.action('sub:home', handlePublicStart);
  bot.action('sub:my_status', handlePublicStatus);
  bot.action('sub:pay_options', handlePayOptions);
  bot.action('sub:pay_usdc', handlePayUsdc);
  bot.action('sub:pay_sol', handlePaySol);
  bot.action('sub:help', handlePublicHelp);

  bot.action('sub:qr_usdc', async (ctx) => {
    if (!ctx.from) return;
    try {
      const quote = PaymentQuoteService.getQuote('USDC', ctx.from.id);
      const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=350x350&data=${encodeURIComponent(quote.solanaPayUrl || '')}`;
      await ctx.replyWithPhoto(qrUrl, {
        caption:
          `📷 <b>SOLANA PAY QR CODE (USDC)</b>\n\n` +
          `Scan with your Phantom app on your phone:\n\n` +
          `<b>Amount:</b> <code>${quote.requiredAmountFormatted}</code>\n` +
          `<b>Treasury:</b> <code>${quote.treasuryWallet}</code>\n\n` +
          `<i>After scanning and sending, submit your transaction signature below.</i>`,
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('✅ I ALREADY PAID', 'sub:prompt_tx_usdc')],
          [Markup.button.callback('⬅️ Back to Payment', 'sub:pay_usdc')],
        ]).reply_markup,
      });
      await ctx.answerCbQuery().catch(() => {});
    } catch (e) {
      await ctx.answerCbQuery('Error displaying QR code.').catch(() => {});
    }
  });

  bot.action('sub:qr_sol', async (ctx) => {
    if (!ctx.from) return;
    try {
      const quote = PaymentQuoteService.getQuote('SOL', ctx.from.id);
      const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=350x350&data=${encodeURIComponent(quote.solanaPayUrl || '')}`;
      await ctx.replyWithPhoto(qrUrl, {
        caption:
          `📷 <b>SOLANA PAY QR CODE (SOL)</b>\n\n` +
          `Scan with your Phantom app on your phone:\n\n` +
          `<b>Amount:</b> <code>${quote.requiredAmountFormatted}</code>\n` +
          `<b>Treasury:</b> <code>${quote.treasuryWallet}</code>\n\n` +
          `<i>After scanning and sending, submit your transaction signature below.</i>`,
        parse_mode: 'HTML',
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('✅ I ALREADY PAID', 'sub:prompt_tx_sol')],
          [Markup.button.callback('⬅️ Back to Payment', 'sub:pay_sol')],
        ]).reply_markup,
      });
      await ctx.answerCbQuery().catch(() => {});
    } catch (e) {
      await ctx.answerCbQuery('Error displaying QR code.').catch(() => {});
    }
  });

  bot.action('sub:prompt_tx_usdc', async (ctx) => handlePromptTx(ctx, 'USDC'));
  bot.action('sub:prompt_tx_sol', async (ctx) => handlePromptTx(ctx, 'SOL'));

  bot.action('sub:check_joined', async (ctx) => {
    if (!ctx.from) return;
    const isMember = await InviteService.isGroupMember(bot, ctx.from.id);
    if (isMember) {
      await ctx.answerCbQuery('✅ Membership confirmed! Starting your trial...', { show_alert: true }).catch(() => {});
      await SubscriptionService.activateTrial(ctx.from.id, bot);
      await handlePublicStatus(ctx);
    } else {
      await ctx.answerCbQuery('⏳ Membership not detected yet. Please join using the link.', { show_alert: true }).catch(() => {});
    }
  });

  bot.action('sub:reenter_group', async (ctx) => {
    if (!ctx.from) return;
    const telegramId = ctx.from.id;
    const subscriber = await Subscriber.findOne({ telegramId });

    if (!subscriber || subscriber.status !== 'active') {
      await ctx.answerCbQuery('An active PRO subscription is required to generate an access link.', { show_alert: true }).catch(() => {});
      return;
    }

    const link = await InviteService.createIndividualInviteLink(bot, telegramId, 'pro');
    if (link) {
      subscriber.lastInviteLink = link;
      await subscriber.save();

      await ctx.reply(
        `🚀 <b>Your VIP Access Link:</b>\n\n${link}\n\n` +
          `<i>Tap the button below to re-enter the signals group. Single-use only.</i>`,
        {
          parse_mode: 'HTML',
          reply_markup: Markup.inlineKeyboard([
            [Markup.button.url('🚀 RE-ENTER SIGNALS GROUP', link)],
            [Markup.button.callback('📊 My Account', 'sub:my_status')],
          ]).reply_markup,
        }
      );
      await ctx.answerCbQuery().catch(() => {});
    } else {
      await ctx.answerCbQuery('Could not generate invite link. Please try again later.', { show_alert: true }).catch(() => {});
    }
  });

  // chat_member event: automatic trial activation upon entering signals group & anti-abuse guard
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

        if (!subscriber) {
          // Usuario desconocido que entró por enlace externo: crear registro pending
          const newSub = await SubscriptionService.getOrCreateSubscriber(
            userId,
            update.new_chat_member.user.username,
            update.new_chat_member.user.first_name
          );
          await SubscriptionService.activateTrial(userId, bot);
          return;
        }

        if (subscriber.status === 'pending' && !subscriber.trialStartedAt) {
          logger.info(`[SUBSCRIPTION] User ${userId} joined group via chat_member event. Activating trial.`);
          await SubscriptionService.activateTrial(userId, bot);
        } else if (subscriber.status === 'active') {
          logger.info(`[SUBSCRIPTION] Active subscriber ${userId} rejoined the signals group.`);
        } else {
          // Punto 5: Intento de re-entrada no autorizada tras haber vencido su trial previo
          logger.warn(`[SUBSCRIPTION] Unauthorized re-entry detected for ${userId} (status=${subscriber.status}). Soft-kicking immediately.`);
          await InviteService.softKickMember(bot, userId);
          await bot.telegram.sendMessage(
            userId,
            `🔴 <b>Unauthorized Access Detected</b>\n\n` +
              `You have already completed your 24-hour free trial.\n\n` +
              `To regain access to the signals group, please activate your PRO membership:`,
            {
              parse_mode: 'HTML',
              reply_markup: Markup.inlineKeyboard([
                [Markup.button.callback(`💳 Activate PRO (${config.subscriptionPriceUsd} USDC)`, 'sub:pay_options')],
                [Markup.button.callback('❓ Support', 'sub:help')],
              ]).reply_markup,
            }
          ).catch(() => {});
        }
      }
    } catch (err: any) {
      logger.warn(`[SUBSCRIPTION] Error handling chat_member update: ${err?.message}`);
    }
  });
}
