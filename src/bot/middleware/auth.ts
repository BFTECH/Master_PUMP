import { Context, MiddlewareFn } from 'telegraf';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';

const inviteLinkCache = new Map<number, { url: string, expiry: number }>();
const authorizationCache = new Map<number, { authorized: boolean; cachedAt: number }>();
const AUTH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CACHE_ENTRIES = 500;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize = MAX_CACHE_ENTRIES): void {
  if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export const authMiddleware: MiddlewareFn<Context> = async (ctx, next) => {
  if (!ctx.from) return;
  const userId = ctx.from.id;

  // 1. Verificación Estricta: Si no es uno de los ADMIN_IDS, bloqueamos de inmediato.
  const isHardcodedAdmin = config.adminIds.includes(userId);

  if (!isHardcodedAdmin) {
    logger.warn(`[AUTH_FAILED] User ${userId} (${ctx.from.username || 'no_username'}) is not in hardcoded admin list: ${config.adminIds.join(',')}`);
    if (ctx.callbackQuery && (ctx.callbackQuery as any).data === 'validate_access') {
      await ctx.answerCbQuery('🚫 Acceso Denegado.', { show_alert: true });
      return;
    }
    await ctx.reply(`🚫 <b>ACCESO DENEGADO</b>\n\nEste bot es privado y no estás autorizado.`, { parse_mode: 'HTML' });
    return;
  }

  // 2. Verificación de Grupo si LOG_GROUP_ID (pulseAlertChatId) está configurado
  let isAuthorized = false;
  const logGroupId = config.pulseAlertChatId;

  if (logGroupId) {
    const isValidateCb = ctx.callbackQuery && (ctx.callbackQuery as any).data === 'validate_access';
    const cached = authorizationCache.get(userId);
    
    if (!isValidateCb && cached && (Date.now() - cached.cachedAt) < AUTH_CACHE_TTL_MS) {
      isAuthorized = cached.authorized;
    } else {
      try {
        const member = await ctx.telegram.getChatMember(logGroupId, userId);
        isAuthorized = ['member', 'administrator', 'creator', 'restricted'].includes(member.status);
      } catch (err) {
        isAuthorized = false;
      }
      setBounded(authorizationCache, userId, { authorized: isAuthorized, cachedAt: Date.now() });
    }
  } else {
    isAuthorized = true;
  }

  if (!isAuthorized) {
    logger.warn(`[AUTH_FAILED] User ${userId} (${ctx.from.username || 'no_username'}) is admin but failed group check for group: ${logGroupId}`);
    if (ctx.callbackQuery && (ctx.callbackQuery as any).data === 'validate_access') {
      await ctx.answerCbQuery('⏳ Aún no has sido aprobado en el grupo o no te has unido.', { show_alert: true });
      return;
    }
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery().catch(() => {});
    }

    let inviteUrl = '';
    if (logGroupId) {
      const cached = inviteLinkCache.get(userId);
      if (cached && cached.expiry > Date.now()) {
        inviteUrl = cached.url;
      } else {
        try {
          const invite = await ctx.telegram.createChatInviteLink(logGroupId, {
            creates_join_request: true,
            name: `Auth: ${ctx.from.first_name}`
          });
          inviteUrl = invite.invite_link;
          setBounded(inviteLinkCache, userId, { url: inviteUrl, expiry: Date.now() + 1000 * 60 * 60 * 24 }); // Cache for 24h
        } catch (e) {
          // Fallback if bot lacks permissions
        }
      }
    }

    if (inviteUrl) {
      await ctx.reply(
        `🚫 <b>ACCESO PRIVADO REQUERIDO</b>\n\n` +
        `Hola Administrador. Para usar el bot debes pertenecer al grupo de socios.\n\n` +
        `Paso 1: Únete al grupo privado usando el botón.\n` +
        `Paso 2: Toca el botón para validar tu acceso.`,
        {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🔗 Solicitar acceso al Grupo', url: inviteUrl }],
              [{ text: '✅ Ya me uní, validar mi acceso', callback_data: 'validate_access' }]
            ]
          }
        }
      );
    } else {
      await ctx.reply(
        `🚫 <b>ERROR DE CONFIGURACIÓN</b>\n\n` +
        `No se pudo verificar tu acceso al grupo de socios (LOG_GROUP_ID inválido o bot sin permisos).`,
        { parse_mode: 'HTML' }
      );
    }
    return;
  }
  return next();
};

export const clearAuthCache = (userId: number) => {
  authorizationCache.delete(userId);
};
export default authMiddleware;
