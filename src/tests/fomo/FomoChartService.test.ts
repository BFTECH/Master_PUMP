import assert from 'assert';
import { PNG } from 'pngjs';
import { renderSparklineHD, renderPumpFunCurve, PricePoint } from '../../engines/fomo/FomoChartService';
import { logger } from '../../shared/logger';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

function countColors(buf: Buffer): { green: number; red: number; nonBg: number } {
  const png: any = PNG.sync.read(buf);
  let green = 0, red = 0, nonBg = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    const r = png.data[i], g = png.data[i + 1], b = png.data[i + 2];
    const isBg = r === 11 && g === 14 && b === 20;
    if (!isBg) nonBg++;
    if (g > 150 && r < 100) green++;
    else if (r > 150 && g < 100) red++;
  }
  return { green, red, nonBg };
}

async function runTests() {
  console.log('🧪 Starting FomoChartService Unit Tests...');

  try {
    // ── Test 1: Pump.fun bonding curve renders valid PNG ────────────────────
    const pumpCurve = renderPumpFunCurve({
      mint: 'TestMint1111111111111111111111111111111111111',
      symbol: 'MOON',
      marketCap: 40000,
      liquidityUsd: 25000,
      buysCount: 15,
      sellsCount: 10,
    });
    const sig1 = pumpCurve.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.strictEqual(sig1, true, 'Pump.fun curve PNG signature present');
    assert.strictEqual(pumpCurve.readUInt32BE(16), 800, 'width 800');
    assert.strictEqual(pumpCurve.readUInt32BE(20), 400, 'height 400');
    const pumpColors = countColors(pumpCurve);
    assert.ok(pumpColors.nonBg > 1000, 'Pump.fun curve has visible content');
    console.log('✅ Test 1 - Pump.fun bonding curve renders valid HD PNG');

    // ── Test 2: Raydium Sparkline HD up-trend renders green ─────────────────
    const pts: PricePoint[] = [
      { t: 0, price: 1.0 }, { t: 1, price: 1.05 }, { t: 2, price: 1.03 },
      { t: 3, price: 1.08 }, { t: 4, price: 1.12 },
    ];
    const up = renderSparklineHD(pts, { mint: 'RaydiumMint', symbol: 'SOL' });
    const sig2 = up.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.strictEqual(sig2, true, 'Sparkline HD signature present');
    const upColors = countColors(up);
    assert.ok(upColors.green > 0, 'up-trend draws green line');
    console.log('✅ Test 2 - Raydium Sparkline HD up-trend renders green');

    // ── Test 3: Raydium Sparkline HD down-trend renders red ─────────────────
    const down = renderSparklineHD([
      { t: 0, price: 1.12 }, { t: 1, price: 1.08 }, { t: 2, price: 1.05 }, { t: 3, price: 1.0 },
    ], { mint: 'RaydiumMint', symbol: 'SOL' });
    const downColors = countColors(down);
    assert.ok(downColors.red > 0, 'down-trend draws red line');
    console.log('✅ Test 3 - Raydium Sparkline HD down-trend renders red');

    console.log('\n🎉 ALL FomoChartService TESTS PASSED!');
  } finally {
    // nothing to clean up
  }
}

runTests().then(() => process.exit(0)).catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
