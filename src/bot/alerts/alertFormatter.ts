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
      let mcapStr = 'Unknown';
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
      let liqStr = 'Unknown';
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

      // Determine Risk level label
      let riskLabel = 'LOW';
      if (alert.scoreSnapshot.riskScore > 70) riskLabel = 'CRITICAL';
      else if (alert.scoreSnapshot.riskScore > 50) riskLabel = 'HIGH';
      else if (alert.scoreSnapshot.riskScore > 35) riskLabel = 'MEDIUM';

      // Holder status
      const top3Ratio = token.metrics && token.metrics.length > 0
        ? (token.metrics[token.metrics.length - 1].buyCount / (token.holders || 1))
        : 0;
      const holderStatus = token.holders > 25 ? 'Healthy / Distributed' : 'Concentrated / Early';

      // Status label based on Alpha Score
      let statusLabel = '👁️ RADAR (MONITOR CLOSELY)';
      if (alert.scoreSnapshot.alphaScore >= 55) {
        statusLabel = '🚀 HIGH CONVICTION';
      } else if (alert.scoreSnapshot.alphaScore >= 48) {
        statusLabel = '🟢 EARLY SIGNAL';
      }

      let header = '🚨 <b>PULSE ALPHA SIGNAL DETECTED</b>';
      if (alert.alertType === 'high_conviction') header = '🚀 <b>HIGH CONVICTION ALPHA DETECTED</b>';
      else if (alert.alertType === 'early_alpha') header = '🟢 <b>EARLY SIGNAL DETECTED</b>';
      else if (alert.alertType === 'radar') header = '👁️ <b>RADAR TOKEN DETECTED</b>';

      // Generate HTML Message
      const message = `
${header}

<b>Token:</b> $${token.symbol.toUpperCase()} (${token.name})
<a href="https://pump.fun/${token.mint}"><code>${token.mint}</code></a>

<b>Age:</b> ${ageStr}
<b>MCAP:</b> ${mcapStr}
<b>Liquidity:</b> ${liqStr}

<b>Alpha Score:</b> <b>${alert.scoreSnapshot.alphaScore}/100</b>
<b>Risk Profile:</b> <b>${riskLabel}</b> (Rug Prob: ${alert.scoreSnapshot.riskScore}%)

<b>Smart Money Activity:</b>
🧠 ${alert.scoreSnapshot.smartMoneyCount} profitable wallets entered

<b>Buy Velocity:</b>
🔥 +${alert.scoreSnapshot.buyVelocity} buys / 60s

<b>Holder Distribution:</b>
👥 ${token.holders} unique holders (${holderStatus})

<b>Status:</b>
<u><b>${statusLabel}</b></u>
`;

      return message.trim();
    } catch (error: any) {
      logger.error(`[ALERT_FORMATTER] Error formatting alert for ${alert.tokenMint}:`, error.message);
      return null;
    }
  }
}
