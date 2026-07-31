import Token from '../../models/Token';
import { IAlert } from '../../models/Alert';
import { logger } from '../../shared/logger';

export class AlertFormatter {
  /**
   * Formats a token alert in a premium, Bloomberg-terminal style.
   */
  public static async format(alert: IAlert): Promise<string | null> {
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
      if (alert.alertType === 'high_conviction') header = '🚀 <b>ALPHA DE ALTA CONVICCIÓN DETECTADO</b>';
      else if (alert.alertType === 'early_alpha') header = '🟢 <b>SEÑAL TEMPRANA DETECTADA</b>';
      else if (alert.alertType === 'safe_early') header = '🛡️ <b>[SOBREVIVIENTE] CRECIMIENTO ORGÁNICO DETECTADO</b>';
      else if (alert.alertType === 'radar') header = '👁️ <b>TOKEN RADAR DETECTADO</b>';
      else if (alert.alertType === 'momentum_surge') header = '🔥 <b>PUMP DE MOMENTUM DETECTADO</b>';
      else if (alert.alertType === 'smart_money_entry') header = '🧠 <b>COMPRA COORDINADA DE SMART MONEY</b>';
      else if (alert.alertType === 'migration') header = '📈 <b>MIGRACIÓN COMPLETADA A RAYDIUM</b>';
      else if (alert.alertType === 'risk_warning') header = '⚠️ <b>ADVERTENCIA DE RIESGO DE RUG / DUMP</b>';
      else if (alert.alertType === 'organic_momentum') header = '🌱 <b>MOMENTUM ORGÁNICO DETECTADO</b>';

      // Generate HTML Message
      const message = `
${header}

<b>Token:</b> <a href="https://dexscreener.com/solana/${token.mint}">$${token.symbol.toUpperCase()} (${token.name})</a>
🔴 <b>Contrato:</b> <a href="https://pump.fun/${token.mint}"><code>${token.mint}</code></a>

<b>Edad:</b> ${ageStr}
<b>Precio:</b> <code>${priceStr}</code>
<b>MCAP:</b> ${mcapStr}
<b>Liquidez:</b> ${liqStr}

<b>Puntuación Alpha:</b> <b>${alert.scoreSnapshot.alphaScore}/100</b>
<b>Momentum:</b> ${alert.scoreSnapshot.momentumScore !== undefined ? alert.scoreSnapshot.momentumScore : 'N/D'}/100
<b>Perfil de Riesgo:</b> <b>${riskLabel}</b> (Prob. de Rug: ${alert.scoreSnapshot.riskScore}%)

<b>Actividad de Smart Money:</b>
🧠 ${alert.scoreSnapshot.smartMoneyCount} wallets rentables entraron

<b>Velocidad de Compra:</b>
🔥 +${alert.scoreSnapshot.buyVelocity} compras / 60s

<b>Distribución de Holders:</b>
👥 ${token.holders} holders únicos (${holderStatus})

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
