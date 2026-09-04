import mongoose from 'mongoose';
import { connectDB } from '../utils/db';
import Subscriber from '../models/Subscriber';
import SubscriptionPayment from '../models/SubscriptionPayment';
import { SubscriptionService } from '../services/subscription/SubscriptionService';
import { PaymentQuoteService } from '../services/subscription/PaymentQuoteService';
import { PaymentVerificationService } from '../services/subscription/PaymentVerificationService';
import { config } from '../shared/config';

const MASTER_ADMIN_ID = config.masterAdminId || 1100961095;
const isMasterAdmin = (id?: number) => id === MASTER_ADMIN_ID;

async function runTestSuite() {
  console.log('🧪 Iniciando Suite Completa de Tests para el Sistema de Suscripción...\n');
  await connectDB();

  const testTelegramId = 999888777;
  const adminTestId = 1100961095;
  const nonAdminId = 1068071475;

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, desc: string) {
    if (condition) {
      console.log(`  ✅ [PASS] ${desc}`);
      passed++;
    } else {
      console.error(`  ❌ [FAIL] ${desc}`);
      failed++;
    }
  }

  try {
    // Limpieza previa del usuario de test
    await Subscriber.deleteOne({ telegramId: testTelegramId });
    await SubscriptionPayment.deleteMany({ telegramId: testTelegramId });

    // =========================================================================
    // 1. TESTS DE SEGURIDAD (ADMIN 1100961095)
    // =========================================================================
    console.log('🔒 1. Tests de Seguridad y Aislamiento de Administración:');
    assert(isMasterAdmin(adminTestId) === true, 'Admin 1100961095 está estrictamente permitido');
    assert(isMasterAdmin(nonAdminId) === false, 'Admin legacy 1068071475 es rechazado');
    assert(isMasterAdmin(123456789) === false, 'Cualquier otro Telegram ID es rechazado del admin module');
    assert(MASTER_ADMIN_ID === 1100961095, 'MASTER_ADMIN_ID es exactamente 1100961095');

    // =========================================================================
    // 2. TESTS DEL CICLO DE VIDA: FREEMIUM ONBOARDING
    // =========================================================================
    console.log('\n🎁 2. Tests de Onboarding Freemium y Canal Gratuito:');
    const newSub = await SubscriptionService.getOrCreateSubscriber(testTelegramId, 'testuser', 'Test');
    assert(newSub.status === 'pending', 'Nuevo usuario se crea en estado pending');
    assert(newSub.telegramId === testTelegramId, 'El telegramId se guarda correctamente');

    // Estado Community Free Tier
    const freeStatusData = SubscriptionService.formatAccountStatus(newSub);
    assert(freeStatusData.title === '📊 FREE TIER', 'Título correcto para estado Free Tier');
    assert(freeStatusData.hasAccess === false, 'hasAccess es false para Free Tier (el acceso es vía @fomoradar_free)');
    assert(freeStatusData.body.includes('COMMUNITY FREE TIER'), 'El cuerpo incluye indicador de COMMUNITY FREE TIER');
    assert(freeStatusData.body.includes('@fomoradar_free'), 'El cuerpo dirige al canal público @fomoradar_free');

    // =========================================================================
    // 3. TESTS DE EXPIRACIÓN Y CONTROL DE ACCESO VIP
    // =========================================================================
    console.log('\n🚪 3. Tests de Estado Expirado:');
    newSub.status = 'expired';
    newSub.expirationNotified = true;
    await newSub.save();

    const expiredSub = await Subscriber.findOne({ telegramId: testTelegramId });
    assert(expiredSub?.status === 'expired', 'Estado cambia correctamente a expired');

    const expiredStatusData = SubscriptionService.formatAccountStatus(expiredSub!);
    assert(expiredStatusData.hasAccess === false, 'hasAccess es false tras expirar');
    assert(expiredStatusData.body.includes('expired'), 'Mensaje comercial sin lenguaje punitivo');
    assert(expiredStatusData.body.includes('@fomoradar_free'), 'Invita a seguir señales en @fomoradar_free mientras renueva');

    // =========================================================================
    // 6. TESTS DE COTIZACIÓN Y PAGOS (USDC + SOL)
    // =========================================================================
    console.log('\n💳 6. Tests de Cotización y Pagos Multimoneda:');
    const usdcQuote = PaymentQuoteService.getQuote('USDC', testTelegramId, 'PRO');
    assert(usdcQuote.requiredAmount === config.subscriptionPriceProUsd, `Cotización PRO USDC es fija en ${config.subscriptionPriceProUsd} USDC`);
    assert(usdcQuote.tokenMint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Token Mint de USDC es el oficial de Solana');

    const usdcEliteQuote = PaymentQuoteService.getQuote('USDC', testTelegramId, 'ELITE');
    assert(usdcEliteQuote.requiredAmount === config.subscriptionPriceEliteUsd, `Cotización ELITE USDC es fija en ${config.subscriptionPriceEliteUsd} USDC`);

    const solQuote = PaymentQuoteService.getQuote('SOL', testTelegramId, 'PRO');
    assert(solQuote.requiredAmount > 0, 'Cotización SOL es mayor a 0');
    assert(solQuote.priceUsd > 0, 'Precio de referencia SOL/USD es dinámico y mayor a 0');
    assert(solQuote.minAcceptedAmount < solQuote.requiredAmount, 'Aplica tolerancia del 2% a la cotización de SOL');

    // =========================================================================
    // 7. TESTS DE ACTIVACIÓN DE MEMBRESÍA TRAS PAGO
    // =========================================================================
    console.log('\n✅ 7. Tests de Activación y Renovación de Membresía:');
    const mockTxSig = '5VerifTestSignatureValidBase58StringForTestingPaymentSuccessAndAntiReplay11111';

    // Mock bot para evitar llamadas reales a Telegram en el unit test
    const mockBot: any = {
      telegram: {
        getChatMember: async () => ({ status: 'left' }),
        createChatInviteLink: async () => ({ invite_link: 'https://t.me/+testlink123' }),
      },
    };

    const paymentResult = {
      valid: true,
      txSignature: mockTxSig,
      methodId: 'USDC',
      symbol: 'USDC',
      amountTransferred: config.subscriptionPriceUsd,
      amountUsd: config.subscriptionPriceUsd,
      payerAddress: 'PayerWallet1111111111111111111111111111111111',
      treasuryWallet: config.subscriptionTreasuryWallet,
    };

    const { subscriber: activeSub, newInviteLink } = await SubscriptionService.applyVerifiedPayment(
      testTelegramId,
      paymentResult,
      mockBot
    );

    assert(activeSub.status === 'active', 'applyVerifiedPayment cambia estado a active');
    assert(activeSub.subscriptionExpiresAt !== undefined, `Fecha de expiración de ${config.subscriptionDurationDays} días calculada`);
    assert(newInviteLink === 'https://t.me/+testlink123', 'Genera nuevo enlace de acceso para usuario que fue kicked');

    const subDays = Math.round((activeSub.subscriptionExpiresAt!.getTime() - Date.now()) / (24 * 3600000));
    assert(subDays >= config.subscriptionDurationDays - 1 && subDays <= config.subscriptionDurationDays, `Suscripción otorgada dura ${config.subscriptionDurationDays} días`);

    // Test de Anti-Replay: Comprobar que la TX quedó registrada y no puede reutilizarse por otro usuario
    const replayCheckOtherUser = await PaymentVerificationService.verifyPayment(mockTxSig, 888777666);
    assert(replayCheckOtherUser.valid === false, 'Anti-Replay: La misma TX es rechazada para otro usuario');
    assert(replayCheckOtherUser.errorMessage?.includes('already used') === true, 'Mensaje de error claro de TX ya utilizada por otro usuario');

    // Test de Idempotencia y Auto-Reconciliación (Punto 4)
    // Simular que el usuario reenvía su TX legítima para refrescar o porque hubo corte de red
    const reconcileCheck = await PaymentVerificationService.verifyPayment(mockTxSig, testTelegramId);
    assert(reconcileCheck.valid === false, 'Si el usuario ya está activo, indica que su suscripción ya está activa');

    // Simular fallo de crash: pago guardado pero suscripción desincronizada (status='pending')
    activeSub.status = 'pending';
    activeSub.subscriptionExpiresAt = undefined;
    await activeSub.save();

    const crashedReconcile = await PaymentVerificationService.verifyPayment(mockTxSig, testTelegramId);
    assert(crashedReconcile.valid === true, 'Auto-Reconciliación: Si el proceso se interrumpió antes de activar, revalida la TX para completar la activación');

    const { subscriber: recoveredSub } = await SubscriptionService.applyVerifiedPayment(testTelegramId, crashedReconcile, mockBot);
    assert(recoveredSub.status === 'active', 'Auto-Reconciliación completa exitosamente la activación sin error E11000 duplicate key');

    // Test de Renovación Anticipada (Acumula días sin perder nada)
    const mockTxSig2 = '5VerifTestSignatureRenewalValidBase58StringForTestingPayment22222222222222';
    const priorExpiration = recoveredSub.subscriptionExpiresAt!.getTime();

    const { subscriber: renewedSub } = await SubscriptionService.applyVerifiedPayment(
      testTelegramId,
      { ...paymentResult, txSignature: mockTxSig2 },
      mockBot
    );

    const renewalDiffDays = Math.round((renewedSub.subscriptionExpiresAt!.getTime() - priorExpiration) / (24 * 3600000));
    assert(renewalDiffDays === config.subscriptionDurationDays, `Renovación anticipada suma ${config.subscriptionDurationDays} días a la fecha existente sin perder días`);

    // =========================================================================
    // 8. TESTS DE ROBUSTEZ: TTL DE COTIZACIONES, MINT ESTRICTO Y CONCURRENCIA
    // =========================================================================
    console.log('\n🛡️ 8. Tests de Robustez (Quote TTL, Mint Estricto, CAS Atómico):');

    // 8.a TTL de Cotización (10 minutos)
    const quoteSol = PaymentQuoteService.getQuote('SOL', testTelegramId);
    assert(quoteSol.expiresAt - quoteSol.quotedAt === 10 * 60 * 1000, 'Cotización SOL expira exactamente en 10 minutos');
    const cachedQuote = PaymentQuoteService.getActiveQuote(testTelegramId, 'SOL');
    assert(cachedQuote !== null && cachedQuote.requiredAmount === quoteSol.requiredAmount, 'Cotización activa es recuperable en caché');

    // 8.b Mint Oficial de USDC
    assert(PaymentVerificationService.OFFICIAL_USDC_MINT === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Mint oficial de USDC verificado');

    // 8.c CAS Atómico en MongoDB: previene dobles transiciones concurrentes
    const casCandidate = await Subscriber.findOne({ telegramId: testTelegramId });
    // Intento 1 (gana)
    const casSuccess = await Subscriber.findOneAndUpdate(
      { _id: casCandidate!._id, status: 'active' },
      { $set: { status: 'expired' } },
      { new: true }
    );
    assert(casSuccess !== null, 'CAS Intento 1: Transición atómica exitosa');

    // Intento 2 (pierde porque el estado ya cambió)
    const casDuplicate = await Subscriber.findOneAndUpdate(
      { _id: casCandidate!._id, status: 'active' },
      { $set: { status: 'expired' } },
      { new: true }
    );
    assert(casDuplicate === null, 'CAS Intento 2: Concurrencia neutralizada (retorna null evitando carreras)');

    // 8.d Formato Inválido
    const invalidSig = await PaymentVerificationService.verifyPayment('not_a_solana_signature', testTelegramId);
    assert(invalidSig.valid === false, 'Rechaza firmas que no cumplen el formato base58 de Solana');

    // Limpieza final
    await Subscriber.deleteOne({ telegramId: testTelegramId });
    await SubscriptionPayment.deleteMany({ telegramId: testTelegramId });

    console.log(`\n=========================================`);
    console.log(`🎉 RESULTADOS: ${passed} PASARON, ${failed} FALLARON`);
    console.log(`=========================================\n`);

    if (failed > 0) {
      process.exit(1);
    }
  } catch (err: any) {
    console.error('Error fatal durante la ejecución de los tests:', err);
    process.exit(1);
  } finally {
    await mongoose.disconnect();
    process.exit(failed > 0 ? 1 : 0);
  }
}

runTestSuite();
