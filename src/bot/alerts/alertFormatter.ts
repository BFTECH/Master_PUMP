import Token from '../../models/Token';
import { IAlert } from '../../models/Alert';
import { logger } from '../../shared/logger';

export class AlertFormatter {
  /**
   * Formats a token alert in a premium, Bloomberg-terminal style.
   */
  public static async format(alert: IAlert, context?: any): Promise<string | null> {
    try {
      const token = await Token.findOne({ mint: alert.tokenMint });
      if (!token) {
        logger.warn(`[ALERT_FORMATTER] Token not found for alert formatting: ${alert.tokenMint}`);
        return null;
      }

      // Format Market Cap
      let mcapStr = 'Desconocido';
      if (token.marketcap !== undefined) {
        if (token.marketcap >= 1000000) {
          mcapStr = `$${(token.marketcap / 1000000).toFixed(2)}M`;
        } else if (token.marketcap >= 1000) {
          mcapStr = `$${(token.marketcap / 1000).toFixed(1)}k`;
        } else {
          mcapStr = `$${token.marketcap.toFixed(0)}`;
        }
      }

      // Format Liquidity
      let liqStr = 'Desconocido';
      if (token.liquidity !== undefined) {
        if (token.liquidity >= 1000000) {
          liqStr = `$${(token.liquidity / 1000000).toFixed(2)}M`;
        } else if (token.liquidity >= 1000) {
          liqStr = `$${(token.liquidity / 1000).toFixed(1)}k`;
        } else {
          liqStr = `$${token.liquidity.toFixed(0)}`;
        }
      }

      // Calculate Age
      const ageMs = Date.now() - token.firstSeenAt.getTime();
      const minutes = Math.floor(ageMs / 60000);
      const seconds = Math.floor((ageMs % 60000) / 1000);
      const ageStr = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;

      // Format Price
      let priceStr = 'Desconocido';
      if (token.marketcap !== undefined) {
        const price = token.marketcap / 1000000000;
        if (price === 0) {
          priceStr = '$0.00';
        } else if (price < 0.00001) {
          priceStr = `$${price.toFixed(8)}`;
        } else {
          priceStr = `$${price.toFixed(6)}`;
        }
      }

      // Determine Risk level label
      let riskLabel = 'BAJO';
      if (alert.scoreSnapshot.riskScore > 70) riskLabel = 'CRÍTICO';
      else if (alert.scoreSnapshot.riskScore > 50) riskLabel = 'ALTO';
      else if (alert.scoreSnapshot.riskScore > 35) riskLabel = 'MEDIO';

      // Holder status
      const top3Ratio = token.metrics && token.metrics.length > 0
        ? (token.metrics[token.metrics.length - 1].buyCount / (token.holders || 1))
        : 0;
      const holderStatus = token.holders > 25 ? 'Saludable / Distribuido' : 'Concentrado / Temprano';

      // Status label based on Alpha Score or Alert Type
      let statusLabel = '👁️ RADAR (MONITOREAR DE CERCA)';
      if (alert.alertType === 'high_conviction' || (alert.scoreSnapshot.alphaScore >= 55 && alert.alertType !== 'organic_momentum')) {
        statusLabel = '🚀 ALTA CONVICCIÓN';
      } else if (alert.alertType === 'early_alpha' || (alert.scoreSnapshot.alphaScore >= 48 && alert.alertType !== 'organic_momentum')) {
        statusLabel = '🟢 SEÑAL TEMPRANA';
      } else if (alert.alertType === 'safe_early') {
        statusLabel = '🛡️ SOBREVIVIENTE (CRECIMIENTO ORGÁNICO SOSTENIDO)';
      } else if (alert.alertType === 'momentum_surge') {
        statusLabel = '🔥 MOMENTUM SURGE (ACELERACIÓN DE VOLUMEN)';
      } else if (alert.alertType === 'smart_money_entry') {
        statusLabel = '🧠 SMART MONEY (COMPRAS COORDINADAS)';
      } else if (alert.alertType === 'migration') {
        statusLabel = '📈 MIGRACIÓN A RAYDIUM (BONDING CURVE 100%)';
      } else if (alert.alertType === 'risk_warning') {
        statusLabel = '⚠️ RIESGO DETECTADO (COMPORTAMIENTO ANÓMALO)';
      } else if (alert.alertType === 'organic_momentum') {
        statusLabel = '🌱 ORGÁNICO (DISTRIBUCIÓN NATURAL DE COMPRADORES)';
      }

      let header = '🚨 <b>SEÑAL DE ALPHA DETECTADA</b>';
      if (alert.alertType === 'smart_money_entry') header = '🧠 <b>FOMO SMART MONEY DETECTADO</b>';
      else if (alert.alertType === 'migration') header = '📈 <b>MIGRACIÓN COMPLETADA A RAYDIUM</b>';

      // ─── NEW PAYLOAD FORMATTING (Direct to Production) ───
      if (alert.alertType === 'smart_money_entry') {
        const cTime = context?.convergenceTimeSec || 'N/D';
        const elite = context?.eliteWalletCount || 0;
        const trusted = context?.trustedWalletCount || 0;
        const totalSmart = context?.smartWalletCount || 0;
        const deployerRisk = context?.deployerRisk || 'LOW';
        const validationStatus = context?.validationStatus || 'UNKNOWN';
        const avgQ = context?.averageQuality ? context.averageQuality.toFixed(1) : 'N/D';
        const maxQ = context?.maxQuality ? context.maxQuality.toFixed(1) : 'N/D';
        const conf = context?.combinedConfidence ? (context.combinedConfidence * 100).toFixed(1) + '%' : 'N/D';

        return `
${header}

<b>Token:</b> <a href="https://dexscreener.com/solana/${token.mint}">$${token.symbol.toUpperCase()} (${token.name})</a>
🔴 <b>Contrato:</b> <a href="https://pump.fun/${token.mint}"><code>${token.mint}</code></a>

<b>Edad:</b> ${ageStr}
<b>Precio:</b> <code>${priceStr}</code>
<b>MCAP:</b> ${mcapStr}

<b>Actividad de Smart Money (Convergencia en ${cTime}s):</b>
👑 ${elite} Elite Wallets
✅ ${trusted} Trusted Wallets
🧠 <b>${totalSmart} Total Smart Wallets</b>

<b>📊 Inteligencia de Wallets:</b>
⭐ <b>Calidad Promedio:</b> ${avgQ} / 100 (Max: ${maxQ})
🛡️ <b>Confianza Combinada:</b> ${conf}

<b>Validación On-Chain:</b>
${validationStatus === 'PASSED' ? '✅ PASSED' : '⚠️ UNKNOWN'} (Riesgo: ${deployerRisk})

<b>Estado:</b>
<u><b>${statusLabel}</b></u>
`.trim();
      }

      // ─── LEGACY FORMATTING (For other generic alerts if they still trigger) ───
      const message = `
${header}

<b>Token:</b> <a href="https://dexscreener.com/solana/${token.mint}">$${token.symbol.toUpperCase()} (${token.name})</a>
🔴 <b>Contrato:</b> <a href="https://pump.fun/${token.mint}"><code>${token.mint}</code></a>

<b>Edad:</b> ${ageStr}
<b>Precio:</b> <code>${priceStr}</code>
<b>MCAP:</b> ${mcapStr}
<b>Liquidez:</b> ${liqStr}

<b>Actividad de Smart Money:</b>
🧠 ${alert.scoreSnapshot?.smartMoneyCount || 0} wallets rentables entraron

<b>Estado:</b>
<u><b>${statusLabel}</b></u>
`;

      return message.trim();
    } catch (error: any) {
      logger.error(`[ALERT_FORMATTER] Error formatting alert for ${alert.tokenMint}:`, error.message);
      return null;
    }
  }
}
