import { config } from '../../shared/config';
import { getSolUsdPrice } from '../../shared/solPrice';
import { PaymentQuote, SubscriptionTier, SUPPORTED_PAYMENT_METHODS } from './PaymentTypes';

export class PaymentQuoteService {
  public static readonly QUOTE_VALIDITY_MS = 10 * 60 * 1000; // 10 minutos estrictos
  private static activeQuotes = new Map<string, PaymentQuote>();

  /**
   * Obtiene la cotización activa vigente para un usuario, si no ha expirado.
   */
  public static getActiveQuote(telegramId: number, methodId: 'USDC' | 'SOL', tier?: SubscriptionTier): PaymentQuote | null {
    if (tier) {
      const key = `${telegramId}:${methodId.toUpperCase()}:${tier}`;
      const quote = this.activeQuotes.get(key);
      if (quote && Date.now() <= quote.expiresAt) return quote;
    }
    // Fallback si no se especificó tier o no se encontró
    for (const t of ['ELITE', 'PRO'] as SubscriptionTier[]) {
      const key = `${telegramId}:${methodId.toUpperCase()}:${t}`;
      const quote = this.activeQuotes.get(key);
      if (quote && Date.now() <= quote.expiresAt) return quote;
    }
    return null;
  }

  /**
   * Genera una cotización estructurada para el método de pago seleccionado y tier.
   */
  public static getQuote(methodId: string, telegramId: number, tier: SubscriptionTier = 'PRO'): PaymentQuote {
    const method = SUPPORTED_PAYMENT_METHODS[methodId.toUpperCase()];
    if (!method) {
      throw new Error(`Método de pago no soportado: ${methodId}`);
    }

    const now = Date.now();
    const expiresAt = now + this.QUOTE_VALIDITY_MS;
    const treasury = config.subscriptionTreasuryWallet;
    const targetUsd = tier === 'ELITE' 
      ? (config.subscriptionPriceEliteUsd || 500) 
      : (config.subscriptionPriceProUsd || 99);

    let quote: PaymentQuote;

    if (method.id === 'USDC') {
      const requiredAmount = targetUsd;
      const minAcceptedAmount = targetUsd; // USDC es 1:1

      const solanaPayUrl = `solana:${treasury}?amount=${requiredAmount}&spl-token=${method.tokenMint}&label=FOMO%20Radar%20${tier}&message=Suscripcion%20${tier}&memo=${telegramId}`;
      const phantomDeepLink = `https://phantom.app/ul/v1/transfer?recipient=${treasury}&amount=${requiredAmount}&token=${method.tokenMint}&memo=${telegramId}`;

      quote = {
        methodId: method.id,
        symbol: method.symbol,
        network: method.network,
        requiredAmount,
        requiredAmountFormatted: `${requiredAmount.toFixed(2)} USDC`,
        minAcceptedAmount,
        priceUsd: 1.0,
        targetPriceUsd: targetUsd,
        treasuryWallet: treasury,
        tokenMint: method.tokenMint,
        quotedAt: now,
        expiresAt,
        solanaPayUrl,
        phantomDeepLink,
        tier,
      };
    } else if (method.id === 'SOL') {
      const solUsdPrice = getSolUsdPrice();
      const exactSol = targetUsd / solUsdPrice;
      const roundedSol = Math.round(exactSol * 10000) / 10000; // 4 decimales
      const tolerance = config.paymentPriceTolerancePercent / 100;
      const minAcceptedAmount = roundedSol * (1 - tolerance);

      const solanaPayUrl = `solana:${treasury}?amount=${roundedSol}&label=FOMO%20Radar%20${tier}&message=Suscripcion%20${tier}&memo=${telegramId}`;
      const phantomDeepLink = `https://phantom.app/ul/v1/transfer?recipient=${treasury}&amount=${roundedSol}&memo=${telegramId}`;

      quote = {
        methodId: method.id,
        symbol: method.symbol,
        network: method.network,
        requiredAmount: roundedSol,
        requiredAmountFormatted: `${roundedSol.toFixed(4)} SOL`,
        minAcceptedAmount,
        priceUsd: solUsdPrice,
        targetPriceUsd: targetUsd,
        treasuryWallet: treasury,
        tokenMint: method.tokenMint,
        quotedAt: now,
        expiresAt,
        solanaPayUrl,
        phantomDeepLink,
        tier,
      };
    } else {
      throw new Error(`Configuración de método no implementada para: ${method.id}`);
    }

    // Registrar en caché activo indexado por telegramId, método y tier
    const key = `${telegramId}:${method.id}:${tier}`;
    this.activeQuotes.set(key, quote);

    return quote;
  }
}
