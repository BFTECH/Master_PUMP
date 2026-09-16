import { PublicKey } from '@solana/web3.js';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { getSolUsdPrice } from '../../shared/solPrice';
import SubscriptionPayment from '../../models/SubscriptionPayment';
import { PaymentVerificationResult, SUPPORTED_PAYMENT_METHODS } from './PaymentTypes';
import { PaymentQuoteService } from './PaymentQuoteService';

export class PaymentVerificationService {
  private static readonly MAX_TX_AGE_SECONDS = 48 * 3600; // Máximo 48 horas de antigüedad
  public static readonly OFFICIAL_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  /**
   * Verifica una transacción de pago on-chain en Solana.
   * La verificación se ejecuta únicamente bajo demanda (zero polling continuo).
   */
  public static async verifyPayment(
    txSignature: string,
    telegramId: number,
    expectedMethodId?: 'USDC' | 'SOL'
  ): Promise<PaymentVerificationResult> {
    const cleanSig = txSignature.trim();

    // 1. Validación de formato de firma base58 en Solana (generalmente 87-88 caracteres)
    if (!/^[1-9A-HJ-NP-za-km-z]{64,100}$/.test(cleanSig)) {
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'Invalid transaction signature format. Make sure to send a complete Solana TX hash.',
      };
    }

    // 2. Control estricto anti-replay e Idempotencia con Auto-Reconciliación (Punto 4)
    const existing = await SubscriptionPayment.findOne({ txSignature: cleanSig });
    if (existing) {
      if (existing.telegramId === telegramId) {
        // Verificar si el usuario ya tiene su membresía activa en Subscriber
        const Subscriber = (await import('../../models/Subscriber')).default;
        const sub = await Subscriber.findOne({ telegramId });
        if (sub && sub.status === 'active' && sub.subscriptionExpiresAt && sub.subscriptionExpiresAt.getTime() > existing.createdAt.getTime()) {
          return {
            valid: false,
            txSignature: cleanSig,
            errorMessage: 'This transaction was already used to activate an active subscription.',
          };
        }

        // Si el pago existe pero el suscriptor no quedó activo (falla interrumpida previa): AUTO-RECONCILIAR
        logger.info(`[PAYMENT] Auto-reconciling interrupted payment for tx=${cleanSig} telegramId=${telegramId}`);
        return {
          valid: true,
          txSignature: cleanSig,
          methodId: existing.methodId as any,
          symbol: existing.symbol,
          amountTransferred: existing.amountTransferred,
          amountUsd: existing.amountUsd,
          payerAddress: existing.payerAddress,
          treasuryWallet: existing.treasuryWallet,
        };
      } else {
        logger.warn(`[PAYMENT] Replay attempt rejected: ${cleanSig} already used by telegramId=${existing.telegramId}`);
        return {
          valid: false,
          txSignature: cleanSig,
          errorMessage: 'This transaction was already used by another user to activate a subscription.',
        };
      }
    }

    // 3. Consulta de la transacción en Solana mediante RpcPoolManager
    logger.info(`[PAYMENT] Starting on-chain verification for tx=${cleanSig} telegramId=${telegramId}`);
    let tx: any = null;

    try {
      // Usamos el pool de RPCs existente respetando el rate-limiting Free Tier
      const connection = RpcPoolManager.getConnectionSync('parsing');
      tx = await connection.getParsedTransaction(cleanSig, {
        maxSupportedTransactionVersion: config.solanaMaxTxVersion,
        commitment: 'confirmed',
      });
    } catch (err: any) {
      logger.error(`[PAYMENT] RPC error fetching tx ${cleanSig}: ${err?.message || err}`);
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'Error querying the Solana blockchain. Please try again in a few seconds.',
      };
    }

    if (!tx) {
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'The transaction is not yet confirmed on Solana. Please wait a moment and verify again.',
      };
    }

    // 4. Verificar confirmación sin errores (meta.err === null)
    if (tx.meta?.err) {
      logger.warn(`[PAYMENT] Tx ${cleanSig} failed on-chain: ${JSON.stringify(tx.meta.err)}`);
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'The transaction failed or was reverted on the Solana blockchain.',
      };
    }

    // 5. Verificar antigüedad (no más de 48 horas)
    const nowSec = Math.floor(Date.now() / 1000);
    if (tx.blockTime && (nowSec - tx.blockTime) > this.MAX_TX_AGE_SECONDS) {
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'The transaction is older than 48 hours and cannot be processed.',
      };
    }

    const treasuryWallet = config.subscriptionTreasuryWallet;
    const proPriceUsd = config.subscriptionPriceProUsd || 99;
    const elitePriceUsd = config.subscriptionPriceEliteUsd || 500;
    const feePayer = tx.transaction?.message?.accountKeys?.[0]?.pubkey?.toBase58?.() ||
      (typeof tx.transaction?.message?.accountKeys?.[0] === 'string' ? tx.transaction.message.accountKeys[0] : 'unknown');

    // 6. Verificar si es pago con USDC (Punto 2: Validación estricta del Mint oficial de USDC)
    const usdcConfig = SUPPORTED_PAYMENT_METHODS.USDC;
    let usdcAmountTransferred = 0;

    // 6.a Comprobar balance post vs pre de USDC para la treasuryWallet
    if (tx.meta?.postTokenBalances && tx.meta?.preTokenBalances) {
      for (const post of tx.meta.postTokenBalances) {
        if (
          post.owner === treasuryWallet &&
          post.mint === this.OFFICIAL_USDC_MINT &&
          post.uiTokenAmount?.uiAmount !== undefined
        ) {
          const pre = tx.meta.preTokenBalances.find(
            (p: any) => p.accountIndex === post.accountIndex && p.mint === this.OFFICIAL_USDC_MINT
          );
          const preAmount = pre?.uiTokenAmount?.uiAmount || 0;
          const diff = post.uiTokenAmount.uiAmount - preAmount;
          if (diff > usdcAmountTransferred) {
            usdcAmountTransferred = diff;
          }
        }
      }
    }

    // 6.b Fallback: buscar en instrucciones parseadas de SPL Token exigiendo el mint oficial
    if (usdcAmountTransferred === 0 && tx.transaction?.message?.instructions) {
      const allInstructions = [
        ...tx.transaction.message.instructions,
        ...(tx.meta?.innerInstructions?.flatMap((i: any) => i.instructions) || []),
      ];

      for (const ix of allInstructions) {
        if (ix.program === 'spl-token' && ix.parsed) {
          const { type, info } = ix.parsed;
          if (type === 'transferChecked') {
            // transferChecked incluye obligatoriamente el campo mint
            if (info.mint === this.OFFICIAL_USDC_MINT) {
              const amount = info.tokenAmount?.uiAmount || 0;
              if (info.destination === treasuryWallet || info.owner === treasuryWallet) {
                if (amount > usdcAmountTransferred) {
                  usdcAmountTransferred = amount;
                }
              }
            }
          } else if (type === 'transfer') {
            // transfer estándar: verificar contra postTokenBalances para garantizar que el mint es USDC oficial
            const isUsdcAccount = tx.meta?.postTokenBalances?.some(
              (tb: any) => (tb.accountIndex === info.destination || tb.owner === treasuryWallet) && tb.mint === this.OFFICIAL_USDC_MINT
            );
            if (isUsdcAccount) {
              const amount = parseFloat(info.amount) / Math.pow(10, usdcConfig.decimals);
              if (amount > usdcAmountTransferred) {
                usdcAmountTransferred = amount;
              }
            }
          }
        }
      }
    }

    if (usdcAmountTransferred >= proPriceUsd) {
      // Determinar tier otorgado: ELITE si pagó >= elitePriceUsd, sino PRO
      const tier: 'PRO' | 'ELITE' = usdcAmountTransferred >= elitePriceUsd ? 'ELITE' : 'PRO';
      logger.info(`[PAYMENT] Valid USDC payment detected: ${usdcAmountTransferred} USDC (${tier}) for telegramId=${telegramId}`);
      return {
        valid: true,
        txSignature: cleanSig,
        methodId: 'USDC',
        symbol: 'USDC',
        amountTransferred: usdcAmountTransferred,
        amountUsd: usdcAmountTransferred,
        payerAddress: feePayer,
        treasuryWallet,
        tier,
      };
    }

    // 7. Verificar si es pago en SOL Nativo (Punto 1 y Punto 3: Validación de SystemProgram + Quote TTL)
    let solNetTransferred = 0;
    const accountKeys = tx.transaction?.message?.accountKeys || [];
    let treasuryIndex = -1;

    for (let i = 0; i < accountKeys.length; i++) {
      const keyStr = typeof accountKeys[i] === 'string' ? accountKeys[i] : accountKeys[i]?.pubkey?.toBase58?.();
      if (keyStr === treasuryWallet) {
        treasuryIndex = i;
        break;
      }
    }

    // 7.a Comprobar delta neto positivo en balances de la tesorería
    if (treasuryIndex !== -1 && tx.meta?.postBalances && tx.meta?.preBalances) {
      const preLamports = tx.meta.preBalances[treasuryIndex] || 0;
      const postLamports = tx.meta.postBalances[treasuryIndex] || 0;
      const diffLamports = postLamports - preLamports;
      if (diffLamports > 0) {
        solNetTransferred = diffLamports / 1e9;
      }
    }

    // 7.b Comprobación cruzada con instrucciones de SystemProgram
    let solInstructionTransferred = 0;
    if (tx.transaction?.message?.instructions) {
      const allInstructions = [
        ...tx.transaction.message.instructions,
        ...(tx.meta?.innerInstructions?.flatMap((i: any) => i.instructions) || []),
      ];

      for (const ix of allInstructions) {
        if (ix.program === 'system' && ix.parsed?.type === 'transfer') {
          const info = ix.parsed.info;
          if (info?.destination === treasuryWallet && info?.lamports) {
            const sol = info.lamports / 1e9;
            solInstructionTransferred += sol;
          }
        }
      }
    }

    // Usar la cantidad efectiva confirmada hacia la tesorería
    const effectiveSolTransferred = Math.max(solNetTransferred, solInstructionTransferred);

    if (effectiveSolTransferred > 0) {
      const activeQuote = PaymentQuoteService.getActiveQuote(telegramId, 'SOL');
      const tolerance = config.paymentPriceTolerancePercent / 100;
      const referencePrice = activeQuote ? activeQuote.priceUsd : getSolUsdPrice();
      const estimatedUsd = Math.round(effectiveSolTransferred * referencePrice);

      const minProSol = (proPriceUsd / referencePrice) * (1 - tolerance);
      const minEliteSol = (elitePriceUsd / referencePrice) * (1 - tolerance);

      if (effectiveSolTransferred >= minProSol) {
        const tier: 'PRO' | 'ELITE' = effectiveSolTransferred >= minEliteSol ? 'ELITE' : 'PRO';
        logger.info(`[PAYMENT] Valid SOL payment detected: ${effectiveSolTransferred} SOL (≈$${estimatedUsd}, tier=${tier}) for telegramId=${telegramId}`);
        return {
          valid: true,
          txSignature: cleanSig,
          methodId: 'SOL',
          symbol: 'SOL',
          amountTransferred: effectiveSolTransferred,
          amountUsd: estimatedUsd,
          payerAddress: feePayer,
          treasuryWallet,
          tier,
        };
      } else {
        logger.warn(`[PAYMENT] Insufficient SOL received: got ${effectiveSolTransferred} SOL, required min PRO is ${minProSol.toFixed(4)} SOL`);
        return {
          valid: false,
          txSignature: cleanSig,
          errorMessage: `Insufficient SOL transferred: received ${effectiveSolTransferred.toFixed(4)} SOL, required minimum for PRO is ${minProSol.toFixed(4)} SOL (≈ $${proPriceUsd} USD).`,
        };
      }
    }

    // 8. Si llegó aquí, no se detectó transferencia suficiente ni en USDC ni en SOL
    logger.warn(`[PAYMENT] No matching transfer to treasury ${treasuryWallet} in tx ${cleanSig}`);
    return {
      valid: false,
      txSignature: cleanSig,
      errorMessage: `No valid transfer of at least ${proPriceUsd} USDC (or equivalent in SOL) detected towards the official treasury wallet.`,
    };
  }
}
