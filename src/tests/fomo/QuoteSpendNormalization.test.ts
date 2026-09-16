import assert from 'assert';
import { resolveQuoteSpend } from '../../shared/quoteSpend';
import { getSolUsdPrice } from '../../shared/solPrice';

/**
 * Regression guard for the paid-amount resolution (flagged repeatedly by static
 * review as `solSpent` vs `quoteSpent` inconsistency, 2026-09-16):
 *
 *   Both fields used to be derived by two separate branches. For a SOL quote
 *   they read DIFFERENT inputs (`quoteSpent` vs `baseAmount`), so the same trade
 *   could be described by two different magnitudes — one shown in the alert, the
 *   other used by the internal conviction math. Every producer sets them equal
 *   today, so nothing was ever mis-scored, but the ambiguity is now impossible:
 *   the amount is resolved ONCE and `solSpent` is that same amount in SOL.
 */

const CASES: Array<{
  name: string;
  input: { quoteSpent?: number; baseAmount?: number; quoteSymbol?: 'SOL' | 'USDC' | 'USDT' };
  expected: { quoteSpent: number; quoteSymbol: string };
}> = [
  {
    name: 'SOL por defecto (sin quoteSymbol): el importe es el pagado',
    input: { baseAmount: 3 },
    expected: { quoteSpent: 3, quoteSymbol: 'SOL' },
  },
  {
    name: 'SOL con quoteSpent distinto de baseAmount: UNA sola magnitud (antes se leían campos distintos)',
    input: { quoteSpent: 7, baseAmount: 1 },
    expected: { quoteSpent: 7, quoteSymbol: 'SOL' },
  },
  {
    name: 'quoteSpent en 0 se trata como ausente (no produce un buyer de magnitud cero)',
    input: { quoteSpent: 0, baseAmount: 2 },
    expected: { quoteSpent: 2, quoteSymbol: 'SOL' },
  },
  {
    name: 'sin importes reportados → 0 (nunca NaN)',
    input: {},
    expected: { quoteSpent: 0, quoteSymbol: 'SOL' },
  },
  {
    name: 'USDC: el importe pagado se conserva tal cual',
    input: { quoteSpent: 500, quoteSymbol: 'USDC' },
    expected: { quoteSpent: 500, quoteSymbol: 'USDC' },
  },
];

async function runTests() {
  console.log('🧪 Starting QuoteSpendNormalization Tests...');
  let failures = 0;

  for (const c of CASES) {
    const r = resolveQuoteSpend(c.input);
    try {
      assert.strictEqual(r.quoteSpent, c.expected.quoteSpent, `quoteSpent en: ${c.name}`);
      assert.strictEqual(r.quoteSymbol, c.expected.quoteSymbol, `quoteSymbol en: ${c.name}`);
      console.log(`✅ ${c.name}`);
    } catch (err: any) {
      failures++;
      console.error(`❌ ${c.name}\n   ${err.message}`);
    }
  }

  // ── Invariante central: con quote SOL, las dos magnitudes son la MISMA. ────
  // Es lo que hace imposible la "inconsistencia" reportada: no hay dos caminos.
  for (const amount of [0.01, 1, 12.5, 1000]) {
    const r = resolveQuoteSpend({ quoteSpent: amount, baseAmount: amount / 2 });
    assert.strictEqual(
      r.solSpent,
      r.quoteSpent,
      `con quote SOL, solSpent debe ser la misma magnitud (${amount})`
    );
  }
  console.log('✅ invariante: quote SOL → solSpent === quoteSpent (una sola fuente)');

  // ── Stablecoins: mismo importe, expresado en SOL para la convicción. ───────
  const price = getSolUsdPrice();
  assert.ok(price > 0, 'el precio de SOL debe ser positivo (fallback de config)');
  for (const quoteSymbol of ['USDC', 'USDT'] as const) {
    const r = resolveQuoteSpend({ quoteSpent: 300, quoteSymbol });
    assert.strictEqual(r.quoteSpent, 300, `${quoteSymbol}: el importe pagado se conserva`);
    assert.strictEqual(
      Math.abs(r.solSpent - 300 / price) < 1e-9,
      true,
      `${quoteSymbol}: solSpent debe ser el importe / precio SOL ($${price})`
    );
  }
  console.log(`✅ stablecoins: solSpent = importe / precio SOL ($${price})`);

  if (failures > 0) throw new Error(`${failures} caso(s) fallaron`);
  console.log('\n🎉 ALL QuoteSpendNormalization TESTS PASSED!');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test suite failed:', err);
    process.exit(1);
  });
