import assert from 'assert';
import { PNG } from 'pngjs';
import { renderSparkline, PricePoint } from '../../engines/fomo/FomoChartService';
import { logger } from '../../shared/logger';

// Stub logger to avoid console spam
logger.info = () => ({} as any);
logger.warn = () => ({} as any);
logger.error = () => ({} as any);
logger.debug = () => ({} as any);

function countColors(buf: Buffer): { green: number; red: number; nonBg: number } {
  const png = PNG.sync.read(buf);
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
    // ── Test 1: valid PNG + correct dimensions ─────────────────────────────
    const pts: PricePoint[] = [
      { t: 0, price: 1.0 }, { t: 1, price: 1.05 }, { t: 2, price: 1.03 },
      { t: 3, price: 1.08 }, { t: 4, price: 1.12 },
    ];
    const up = renderSparkline(pts);
    const sig = up.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.strictEqual(sig, true, 'PNG signature present');
    assert.strictEqual(up.readUInt32BE(16), 800, 'width 800');
    assert.strictEqual(up.readUInt32BE(20), 400, 'height 400');
    const upColors = countColors(up);
    assert.ok(upColors.green > 0, 'up-trend draws green line');
    assert.ok(upColors.nonBg > 1000, 'chart has visible content');
    console.log('✅ Test 1 - up-trend renders a valid green PNG');

    // ── Test 2: down-trend draws red ───────────────────────────────────────
    const down = renderSparkline([
      { t: 0, price: 1.12 }, { t: 1, price: 1.08 }, { t: 2, price: 1.05 }, { t: 3, price: 1.0 },
    ]);
    const downColors = countColors(down);
    assert.ok(downColors.red > 0, 'down-trend draws red line');
    assert.strictEqual(downColors.green, 0, 'no green on a down-trend');
    console.log('✅ Test 2 - down-trend renders red');

    // ── Test 3: deterministic (same input → same bytes) ────────────────────
    const a = renderSparkline(pts);
    const b = renderSparkline(pts);
    assert.strictEqual(a.equals(b), true, 'renderer is deterministic');
    console.log('✅ Test 3 - deterministic output');

    console.log('\n🎉 ALL FomoChartService TESTS PASSED!');
  } finally {
    // nothing to clean up
  }
}

runTests().then(() => process.exit(0)).catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
