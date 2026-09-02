import { PublicKey } from '@solana/web3.js';
import { config } from '../../shared/config';
import { logger } from '../../shared/logger';
import { RpcPoolManager } from '../../providers/RpcPoolManager';
import { getSolUsdPrice } from '../../shared/solPrice';
import SubscriptionPayment from '../../models/SubscriptionPayment';
import { PaymentVerificationResult, SUPPORTED_PAYMENT_METHODS } from './PaymentTypes';

export class PaymentVerificationService {
  private static readonly MAX_TX_AGE_SECONDS = 48 * 3600; // Máximo 48 horas de antigüedad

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
        errorMessage: 'Formato de firma inválido. Asegúrate de enviar la firma (TX hash) completa de Solana.',
      };
    }

    // 2. Control estricto anti-replay: verificar si ya fue procesada
    const existing = await SubscriptionPayment.findOne({ txSignature: cleanSig });
    if (existing) {
      logger.warn(`[PAYMENT] Replay attempt rejected: ${cleanSig} already used by telegramId=${existing.telegramId}`);
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'Esta transacción ya fue utilizada anteriormente para activar una suscripción.',
      };
    }

    // 3. Consulta de la transacción en Solana mediante RpcPoolManager
    logger.info(`[PAYMENT] Starting on-chain verification for tx=${cleanSig} telegramId=${telegramId}`);
    let tx: any = null;

    try {
      // Usamos el pool de RPCs existente respetando el rate-limiting Free Tier
      const connection = RpcPoolManager.getConnectionSync('parsing');
      tx = await connection.getParsedTransaction(cleanSig, {
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed',
      });
    } catch (err: any) {
      logger.error(`[PAYMENT] RPC error fetching tx ${cleanSig}: ${err?.message || err}`);
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'Error al consultar la blockchain de Solana. Por favor intenta nuevamente en unos segundos.',
      };
    }

    if (!tx) {
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'La transacción todavía no aparece confirmada en Solana. Espera unos momentos y vuelve a verificar.',
      };
    }

    // 4. Verificar confirmación sin errores
    if (tx.meta?.err) {
      logger.warn(`[PAYMENT] Tx ${cleanSig} failed on-chain: ${JSON.stringify(tx.meta.err)}`);
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'La transacción falló o fue cancelada en la blockchain de Solana.',
      };
    }

    // 5. Verificar antigüedad (no más de 48 horas)
    const nowSec = Math.floor(Date.now() / 1000);
    if (tx.blockTime && (nowSec - tx.blockTime) > this.MAX_TX_AGE_SECONDS) {
      return {
        valid: false,
        txSignature: cleanSig,
        errorMessage: 'La transacción tiene más de 48 horas de antigüedad y no puede ser procesada.',
      };
    }

    const treasuryWallet = config.subscriptionTreasuryWallet;
    const targetUsd = config.subscriptionPriceUsd;
    const feePayer = tx.transaction?.message?.accountKeys?.[0]?.pubkey?.toBase58?.() ||
      (typeof tx.transaction?.message?.accountKeys?.[0] === 'string' ? tx.transaction.message.accountKeys[0] : 'desconocido');

    // 6. Verificar si es pago con USDC (SPL Token)
    const usdcConfig = SUPPORTED_PAYMENT_METHODS.USDC;
    let usdcAmountTransferred = 0;

    // 6.a Comprobar balance post vs pre de USDC para la treasuryWallet
    if (tx.meta?.postTokenBalances && tx.meta?.preTokenBalances) {
      for (const post of tx.meta.postTokenBalances) {
        if (
          post.owner === treasuryWallet &&
          post.mint === usdcConfig.tokenMint &&
          post.uiTokenAmount?.uiAmount !== undefined
        ) {
          const pre = tx.meta.preTokenBalances.find(
            (p: any) => p.accountIndex === post.accountIndex && p.mint === usdcConfig.tokenMint
          );
          const preAmount = pre?.uiTokenAmount?.uiAmount || 0;
          const diff = post.uiTokenAmount.uiAmount - preAmount;
          if (diff > usdcAmountTransferred) {
            usdcAmountTransferred = diff;
          }
        }
      }
    }

    // 6.b Fallback: buscar en instrucciones parseadas de SPL Token
    if (usdcAmountTransferred === 0 && tx.transaction?.message?.instructions) {
      const allInstructions = [
        ...tx.transaction.message.instructions,
        ...(tx.meta?.innerInstructions?.flatMap((i: any) => i.instructions) || []),
      ];

      for (const ix of allInstructions) {
        if (ix.program === 'spl-token' && ix.parsed) {
          const { type, info } = ix.parsed;
          if (type === 'transfer' || type === 'transferChecked') {
            const amount = type === 'transferChecked'
              ? info.tokenAmount?.uiAmount
              : parseFloat(info.amount) / Math.pow(10, usdcConfig.decimals);

            if (info.destination === treasuryWallet || info.owner === treasuryWallet) {
              if (amount > usdcAmountTransferred) {
                usdcAmountTransferred = amount;
              }
            }
          }
        }
      }
    }

    if (usdcAmountTransferred >= targetUsd) {
      // Pago USDC Válido
      logger.info(`[PAYMENT] Valid USDC payment detected: ${usdcAmountTransferred} USDC for telegramId=${telegramId}`);
      return {
        valid: true,
        txSignature: cleanSig,
        methodId: 'USDC',
        symbol: 'USDC',
        amountTransferred: usdcAmountTransferred,
        amountUsd: usdcAmountTransferred,
        payerAddress: feePayer,
        treasuryWallet,
      };
    }

    // 7. Verificar si es pago en SOL Nativo
    let solAmountTransferred = 0;
    const accountKeys = tx.transaction?.message?.accountKeys || [];
    let treasuryIndex = -1;

    for (let i = 0; i < accountKeys.length; i++) {
      const keyStr = typeof accountKeys[i] === 'string' ? accountKeys[i] : accountKeys[i]?.pubkey?.toBase58?.();
      if (keyStr === treasuryWallet) {
        treasuryIndex = i;
        break;
      }
    }

    if (treasuryIndex !== -1 && tx.meta?.postBalances && tx.meta?.preBalances) {
      const preLamports = tx.meta.preBalances[treasuryIndex] || 0;
      const postLamports = tx.meta.postBalances[treasuryIndex] || 0;
      const diffLamports = postLamports - preLamports;
      if (diffLamports > 0) {
        solAmountTransferred = diffLamports / 1e9;
      }
    }

    // Fallback: verificar instrucciones de transferencia del SystemProgram hacia la treasury
    if (solAmountTransferred === 0 && tx.transaction?.message?.instructions) {
      const allInstructions = [
        ...tx.transaction.message.instructions,
        ...(tx.meta?.innerInstructions?.flatMap((i: any) => i.instructions) || []),
      ];

      for (const ix of allInstructions) {
        if (ix.program === 'system' && ix.parsed?.type === 'transfer') {
          const info = ix.parsed.info;
          if (info?.destination === treasuryWallet && info?.lamports) {
            const sol = info.lamports / 1e9;
            if (sol > solAmountTransferred) {
              solAmountTransferred = sol;
            }
          }
        }
      }
    }

    if (solAmountTransferred > 0) {
      const currentSolPrice = getSolUsdPrice();
      const requiredSol = targetUsd / currentSolPrice;
      const tolerance = config.paymentPriceTolerancePercent / 100;
      const minAcceptedSol = requiredSol * (1 - tolerance);

      if (solAmountTransferred >= minAcceptedSol) {
        const estimatedUsd = Math.round(solAmountTransferred * currentSolPrice);
        logger.info(`[PAYMENT] Valid SOL payment detected: ${solAmountTransferred} SOL (≈$${estimatedUsd}) for telegramId=${telegramId}`);
        return {
          valid: true,
          txSignature: cleanSig,
          methodId: 'SOL',
          symbol: 'SOL',
          amountTransferred: solAmountTransferred,
          amountUsd: estimatedUsd,
          payerAddress: feePayer,
          treasuryWallet,
        };
      } else {
        logger.warn(`[PAYMENT] Insufficient SOL received: got ${solAmountTransferred} SOL, required min ${minAcceptedSol.toFixed(4)} SOL`);
        return {
          valid: false,
          txSignature: cleanSig,
          errorMessage: `El importe transferido (${solAmountTransferred.toFixed(4)} SOL) es inferior al mínimo requerido (${minAcceptedSol.toFixed(4)} SOL ≈ $${targetUsd} USD).`,
        };
      }
    }

    // 8. Si llegó aquí, no se detectó transferencia suficiente ni en USDC ni en SOL
    logger.warn(`[PAYMENT] No matching transfer to treasury ${treasuryWallet} in tx ${cleanSig}`);
    return {
      valid: false,
      txSignature: cleanSig,
      errorMessage: 'No se detectó una transferencia válida de 200 USDC o equivalente en SOL hacia la wallet de tesorería indicada.',
    };
  }
}
