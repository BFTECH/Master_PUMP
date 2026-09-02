import { Telegraf } from 'telegraf';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';

export class InviteService {
  /**
   * Genera un enlace de invitación único e individual de 1 solo uso para el grupo de señales.
   */
  public static async createIndividualInviteLink(
    bot: Telegraf,
    telegramId: number,
    nameSuffix?: string
  ): Promise<string | null> {
    const chatId = config.pulseAlertChatId;
    if (!chatId) {
      logger.error('[INVITE_SERVICE] Cannot create invite: PULSE_ALERT_CHAT_ID is not configured');
      return null;
    }

    try {
      const inviteName = `FOMO_${telegramId}_${nameSuffix || 'access'}`;
      // expire_date en 3 días para dar margen de ingreso al usuario
      const expireDate = Math.floor(Date.now() / 1000) + 3 * 24 * 3600;

      const invite = await bot.telegram.createChatInviteLink(chatId, {
        member_limit: 1,
        expire_date: expireDate,
        name: inviteName.substring(0, 32),
      });

      logger.info(`[INVITE_SERVICE] Created 1-use invite link for telegramId=${telegramId}`);
      return invite.invite_link;
    } catch (err: any) {
      logger.error(`[INVITE_SERVICE] Error generating invite link for telegramId=${telegramId}: ${err?.message || err}`);
      return null;
    }
  }

  /**
   * Comprueba si un usuario es miembro actual del grupo de señales.
   */
  public static async isGroupMember(bot: Telegraf, telegramId: number): Promise<boolean> {
    const chatId = config.pulseAlertChatId;
    if (!chatId) return false;

    try {
      const member = await bot.telegram.getChatMember(chatId, telegramId);
      return ['member', 'administrator', 'creator', 'restricted'].includes(member.status);
    } catch (err: any) {
      return false;
    }
  }

  /**
   * Realiza un soft-kick del usuario del grupo (banChatMember seguido inmediatamente de unbanChatMember).
   * Remueve al usuario del grupo sin dejarlo en la lista negra permanente.
   */
  public static async softKickMember(bot: Telegraf, telegramId: number): Promise<boolean> {
    const chatId = config.pulseAlertChatId;
    if (!chatId) return false;

    try {
      logger.info(`[INVITE_SERVICE] Performing soft-kick on telegramId=${telegramId} from group=${chatId}`);
      await bot.telegram.banChatMember(chatId, telegramId);
      await bot.telegram.unbanChatMember(chatId, telegramId, { only_if_banned: true });
      return true;
    } catch (err: any) {
      logger.warn(`[INVITE_SERVICE] Soft-kick failed for telegramId=${telegramId}: ${err?.message || err}`);
      return false;
    }
  }
}
