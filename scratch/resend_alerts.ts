/**
 * Script temporal: reenviar alertas high_conviction de hoy que no llegaron al grupo.
 * Uso: npx ts-node scratch/resend_alerts.ts
 */
import mongoose from 'mongoose';
import { Telegram, Markup } from 'telegraf';
import { config } from '../src/shared/config';
import Alert from '../src/models/Alert';
import Token from '../src/models/Token';
import { getSystemConfig } from '../src/models/SystemConfig';

async function formatMessage(alert: any, token: any): Promise<string> {
  let mcapStr = 'Desconocido';
  if (token.marketcap !== undefined) {
    if (token.marketcap >= 1_000_000) mcapStr = `$${(token.marketcap / 1_000_000).toFixed(2)}M`;
    else if (token.marketcap >= 1_000)  mcapStr = `$${(token.marketcap / 1_000).toFixed(1)}k`;
    else mcapStr = `$${token.marketcap.toFixed(0)}`;
  }

  let liqStr = 'Desconocido';
  if (token.liquidity !== undefined) {
    if (token.liquidity >= 1_000_000) liqStr = `$${(token.liquidity / 1_000_000).toFixed(2)}M`;
    else if (token.liquidity >= 1_000)  liqStr = `$${(token.liquidity / 1_000).toFixed(1)}k`;
    else liqStr = `$${token.liquidity.toFixed(0)}`;
  }

  const ageMs = Date.now() - new Date(token.firstSeenAt).getTime();
  const mins = Math.floor(ageMs / 60000);
  const secs = Math.floor((ageMs % 60000) / 1000);
  const ageStr = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;

  let priceStr = 'Desconocido';
  if (token.marketcap !== undefined) {
    const price = token.marketcap / 1_000_000_000;
    priceStr = price < 0.00001 ? `$${price.toFixed(8)}` : `$${price.toFixed(6)}`;
  }

  let riskLabel = 'BAJO';
  if (alert.scoreSnapshot.riskScore > 70) riskLabel = 'CRÍTICO';
  else if (alert.scoreSnapshot.riskScore > 50) riskLabel = 'ALTO';
  else if (alert.scoreSnapshot.riskScore > 35) riskLabel = 'MEDIO';

  const holderStatus = token.holders > 25 ? 'Saludable / Distribuido' : 'Concentrado / Temprano';

  return `
🚀 <b>ALPHA DE ALTA CONVICCIÓN DETECTADO</b>
<i>⚠️ [REENVÍO - enviada originalmente a las ${new Date(alert.createdAt).toLocaleTimeString('es', { timeZone: 'UTC' })} UTC]</i>

<b>Token:</b> <a href="https://dexscreener.com/solana/${token.mint}">$${token.symbol.toUpperCase()} (${token.name})</a>
🔴 <b>Contrato:</b> <a href="https://pump.fun/${token.mint}"><code>${token.mint}</code></a>

<b>Edad:</b> ${ageStr}
<b>Precio:</b> <code>${priceStr}</code>
<b>MCAP:</b> ${mcapStr}
<b>Liquidez:</b> ${liqStr}

<b>Puntuación Alpha:</b> <b>${alert.scoreSnapshot.alphaScore}/100</b>
<b>Momentum:</b> ${alert.scoreSnapshot.momentumScore ?? 'N/D'}/100
<b>Perfil de Riesgo:</b> <b>${riskLabel}</b> (Prob. de Rug: ${alert.scoreSnapshot.riskScore}%)

<b>Actividad de Smart Money:</b>
🧠 ${alert.scoreSnapshot.smartMoneyCount} wallets rentables entraron

<b>Velocidad de Compra:</b>
🔥 +${alert.scoreSnapshot.buyVelocity} compras / 60s

<b>Distribución de Holders:</b>
👥 ${token.holders} holders únicos (${holderStatus})

<b>Estado:</b>
<u><b>🚀 ALTA CONVICCIÓN</b></u>
`.trim();
}

async function main() {
  console.log('🔌 Conectando a MongoDB...');
  await mongoose.connect(config.mongoUri);
  console.log('✅ Conectado\n');

  const sysConfig = await getSystemConfig();
  const channelId = sysConfig.alertChannelId || config.pulseAlertChatId;

  if (!channelId) {
    console.error('❌ No hay alertChannelId configurado. Abortando.');
    process.exit(1);
  }

  if (!config.telegramToken) {
    console.error('❌ No hay TELEGRAM_TOKEN. Abortando.');
    process.exit(1);
  }

  console.log(`📡 Canal de destino: ${channelId}`);

  // Buscar las alertas high_conviction de hoy (campo correcto: telegramSent)
  const startOfDay = new Date('2026-06-04T00:00:00Z');
  const alerts = await Alert.find({
    alertType: 'high_conviction',
    telegramSent: true,
    createdAt: { $gte: startOfDay }
  }).sort({ createdAt: 'asc' });

  console.log(`\n📋 Encontradas ${alerts.length} alertas high_conviction hoy:\n`);
  for (const a of alerts) {
    console.log(`  - ID: ${a._id} | Token: ${a.tokenMint} | Creada: ${a.createdAt.toISOString()}`);
  }

  if (alerts.length === 0) {
    console.log('⚠️ No hay alertas para reenviar.');
    process.exit(0);
  }

  const telegram = new Telegram(config.telegramToken);

  for (const alert of alerts) {
    try {
      const token = await Token.findOne({ mint: alert.tokenMint });
      if (!token) {
        console.warn(`⚠️  Token no encontrado en DB para mint: ${alert.tokenMint}`);
        continue;
      }

      const message = await formatMessage(alert, token);
      const keyboard = Markup.inlineKeyboard([
        [
          Markup.button.url('💊 Comprar', `https://pump.fun/${alert.tokenMint}`),
          Markup.button.url('📈 Ver Gráfica', `https://dexscreener.com/solana/${alert.tokenMint}`)
        ]
      ]);

      console.log(`\n📤 Enviando alerta para ${token.symbol} (${alert.tokenMint})...`);
      await telegram.sendMessage(channelId, message, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: keyboard.reply_markup
      });

      console.log(`✅ Enviada correctamente: $${token.symbol}`);
      // Pequeña pausa para no exceder rate limit de Telegram
      await new Promise(r => setTimeout(r, 1500));
    } catch (err: any) {
      console.error(`❌ Error enviando alerta ${alert._id}:`, err.message);
    }
  }

  console.log('\n🎉 Reenvío completado.');
  await mongoose.disconnect();
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
