import { config } from '../../shared/config';
import { getSolUsdPrice } from '../../shared/solPrice';
import { PaymentQuote, SUPPORTED_PAYMENT_METHODS } from './PaymentTypes';

export class PaymentQuoteService {
  public static readonly QUOTE_VALIDITY_MS = 10 * 60 * 1000; // 10 minutos estrictos
  private static activeQuotes = new Map<string, PaymentQuote>();

  /**
   * Obtiene la cotización activa vigente para un usuario, si no ha expirado.
   */
  public static getActiveQuote(telegramId: number, methodId: 'USDC' | 'SOL'): PaymentQuote | null {
    const key = `${telegramId}:${methodId.toUpperCase()}`;
    const quote = this.activeQuotes.get(key);
    if (!quote) return null;

    if (Date.now() > quote.expiresAt) {
      this.activeQuotes.delete(key);
      return null;
    }
    return quote;
  }

  /**
   * Genera una cotización estructurada para el método de pago seleccionado.
   */
  public static getQuote(methodId: string, telegramId: number): PaymentQuote {
    const method = SUPPORTED_PAYMENT_METHODS[methodId.toUpperCase()];
    if (!method) {
      throw new Error(`Método de pago no soportado: ${methodId}`);
    }

    const now = Date.now();
    const expiresAt = now + this.QUOTE_VALIDITY_MS;
    const treasury = config.subscriptionTreasuryWallet;
    const targetUsd = config.subscriptionPriceUsd;

    let quote: PaymentQuote;

    if (method.id === 'USDC') {
      const requiredAmount = targetUsd;
      const minAcceptedAmount = targetUsd; // USDC es 1:1

      const solanaPayUrl = `solana:${treasury}?amount=${requiredAmount}&spl-token=${method.tokenMint}&label=FOMO%20Radar%20PRO&message=Suscripcion%2030%20dias&memo=${telegramId}`;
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
      };
    } else if (method.id === 'SOL') {
      const solUsdPrice = getSolUsdPrice();
      // Cálculo dinámico del equivalente a targetUsd (200 USD)
      const exactSol = targetUsd / solUsdPrice;
      const roundedSol = Math.round(exactSol * 10000) / 10000; // 4 decimales
      const tolerance = config.paymentPriceTolerancePercent / 100;
      const minAcceptedAmount = roundedSol * (1 - tolerance);

      const solanaPayUrl = `solana:${treasury}?amount=${roundedSol}&label=FOMO%20Radar%20PRO&message=Suscripcion%2030%20dias&memo=${telegramId}`;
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
      };
    } else {
      throw new Error(`Configuración de método no implementada para: ${method.id}`);
    }

    // Registrar en caché activo
    const key = `${telegramId}:${method.id}`;
    this.activeQuotes.set(key, quote);

    return quote;
  }
}
