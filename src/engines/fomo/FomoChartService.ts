/**
 * FomoChartService — low-latency chart thumbnail for FOMO signals.
 * =============================================================================
 * Free OHLCV sources (GeckoTerminal, DexScreener candles, Birdeye, pump.fun)
 * are rate-limited / Cloudflare-blocked from the VPS, so this renders a
 * lightweight SPARKLINE from DexScreener's token endpoint, which is reliably
 * reachable:
 *
 *   GET https://api.dexscreener.com/latest/dex/tokens/{mint}
 *     → priceUsd + priceChange { m5, h1, h6, h24 } + volume { m5, h1, h6, h24 }
 *
 * The priceChange percentages are inverted to reconstruct up to 5 price points
 * (24h → 6h → 1h → 5m → now), then drawn as an area line chart + volume bars
 * with pure JS + `pngjs` (no native canvas, ~tens of ms). Everything below is
 * derived from ONE DexScreener response — improving the visuals adds ZERO
 * network latency.
 */
import { PNG } from 'pngjs';
import { logger } from '../../shared/logger';

const DEXSCREENER_TOKEN_API = 'https://api.dexscreener.com/latest/dex/tokens';

const W = 800;
const H = 400;
const PAD_TOP = 30;
const PAD_SIDE = 12;
const PAD_BOTTOM = 16;   // timeframe labels
const VOLUME_H = 46;     // volume bars panel
const PRICE_GUTTER = 64; // right-side space for price labels

// ── Colors (RGBA) ────────────────────────────────────────────────────────────
const BG: [number, number, number, number] = [11, 14, 20, 255];      // #0b0e14
const GRID: [number, number, number, number] = [26, 31, 46, 255];     // #1a1f2e
const GREEN: [number, number, number, number] = [34, 197, 94, 255];   // #22c55e
const RED: [number, number, number, number] = [239, 68, 68, 255];     // #ef4444
const AREA_GREEN: [number, number, number, number] = [17, 46, 32, 255];
const AREA_RED: [number, number, number, number] = [46, 17, 24, 255];
const VOL_GREEN: [number, number, number, number] = [34, 197, 94, 110];
const VOL_RED: [number, number, number, number] = [239, 68, 68, 110];
const TEXT: [number, number, number, number] = [156, 163, 175, 255];  // #9ca3af
const TEXT_DIM: [number, number, number, number] = [100, 110, 128, 255];

export interface PricePoint {
  t: number;       // epoch ms
  price: number;
  label?: string;  // timeframe label ("24H", "6H", "1H", "5M", "AHORA")
  volume?: number; // USD volume for that window (historical points only)
}

function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(id));
}

// ── Tiny 3×5 bitmap font ─────────────────────────────────────────────────────
const GLYPHS: Record<string, string[]> = {
  '0': ['###', '#.#', '#.#', '#.#', '###'],
  '1': ['.#.', '##.', '.#.', '.#.', '###'],
  '2': ['###', '..#', '###', '#..', '###'],
  '3': ['###', '..#', '###', '..#', '###'],
  '4': ['#.#', '#.#', '###', '..#', '..#'],
  '5': ['###', '#..', '###', '..#', '###'],
  '6': ['###', '#..', '###', '#.#', '###'],
  '7': ['###', '..#', '..#', '..#', '..#'],
  '8': ['###', '#.#', '###', '#.#', '###'],
  '9': ['###', '#.#', '###', '..#', '###'],
  '.': ['...', '...', '...', '...', '.#.'],
  '-': ['...', '...', '###', '...', '...'],
  '+': ['...', '.#.', '###', '.#.', '...'],
  '$': ['.#.', '###', '#..', '###', '.#.'],
  '%': ['#.#', '..#', '.#.', '#..', '#.#'],
  'K': ['#.#', '#.#', '##.', '#.#', '#.#'],
  'k': ['#..', '#.#', '##.', '#.#', '#.#'],
  'A': ['.#.', '#.#', '###', '#.#', '#.#'],
  'H': ['#.#', '#.#', '###', '#.#', '#.#'],
  'O': ['###', '#.#', '#.#', '#.#', '###'],
  'R': ['###', '#.#', '###', '#.#', '#.#'],
  'M': ['#.#', '###', '#.#', '#.#', '#.#'],
};

function setPx(png: PNG, x: number, y: number, c: [number, number, number, number]): void {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const i = (y * png.width + x) << 2;
  png.data[i] = c[0];
  png.data[i + 1] = c[1];
  png.data[i + 2] = c[2];
  png.data[i + 3] = c[3];
}

/** Blend a semi-transparent color over the existing pixel (for gradient fill). */
function blendPx(png: PNG, x: number, y: number, c: [number, number, number, number], alpha: number): void {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const i = (y * png.width + x) << 2;
  const a = alpha / 255;
  png.data[i] = Math.round(png.data[i] * (1 - a) + c[0] * a);
  png.data[i + 1] = Math.round(png.data[i + 1] * (1 - a) + c[1] * a);
  png.data[i + 2] = Math.round(png.data[i + 2] * (1 - a) + c[2] * a);
  // keep alpha opaque
  png.data[i + 3] = 255;
}

function fillRect(png: PNG, x0: number, y0: number, x1: number, y1: number, c: [number, number, number, number]): void {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) setPx(png, x, y, c);
  }
}

function drawText(png: PNG, x: number, y: number, str: string, c: [number, number, number, number], scale = 2): void {
  let cx = x;
  for (const ch of str) {
    const glyph = GLYPHS[ch];
    if (glyph) {
      for (let gy = 0; gy < 5; gy++) {
        for (let gx = 0; gx < 3; gx++) {
          if (glyph[gy][gx] === '#') {
            fillRect(png, cx + gx * scale, y + gy * scale, cx + gx * scale + scale - 1, y + gy * scale + scale - 1, c);
          }
        }
      }
      cx += 4 * scale;
    } else {
      cx += 3 * scale;
    }
  }
}

function textWidth(str: string, scale = 2): number {
  let w = 0;
  for (const ch of str) w += GLYPHS[ch] ? 4 * scale : 3 * scale;
  return w;
}

function fmtPrice(p: number): string {
  if (p >= 1000) return `$${(p / 1000).toFixed(1)}K`;
  if (p >= 1) return `$${p.toFixed(2)}`;
  if (p >= 0.01) return `$${p.toFixed(4)}`;
  return `$${p.toPrecision(3)}`;
}

/**
 * Renders the reconstructed price points as an area line chart with volume
 * bars, price/timeframe labels and a current-price line. Pure JS (pngjs).
 */
export function renderSparkline(points: PricePoint[]): Buffer {
  const png = new PNG({ width: W, height: H });
  fillRect(png, 0, 0, W - 1, H - 1, BG);

  const prices = points.map((p) => p.price);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const span = max - min || 1;

  const chartTop = PAD_TOP;
  const chartBottom = H - 1 - PAD_BOTTOM - VOLUME_H;
  const chartLeft = PAD_SIDE;
  const chartRight = W - 1 - PAD_SIDE - PRICE_GUTTER;
  const chartW = chartRight - chartLeft;
  const chartH = chartBottom - chartTop;

  const yFor = (price: number) => Math.round(chartBottom - ((price - min) / span) * chartH);

  // ── Grid + price labels (min / mid / max) ─────────────────────────────────
  for (let i = 0; i <= 4; i++) {
    const gy = Math.round(chartTop + (chartH * i) / 4);
    for (let x = chartLeft; x <= chartRight; x++) setPx(png, x, gy, GRID);
    const price = max - (span * i) / 4;
    if (i === 0 || i === 2 || i === 4) {
      const label = fmtPrice(price);
      drawText(png, chartRight + 8, gy - 5, label, i === 0 ? TEXT : TEXT_DIM, 2);
    }
  }

  const n = points.length;
  const xs = points.map((_, i) => Math.round(chartLeft + (i / Math.max(n - 1, 1)) * chartW));
  const ys = points.map((p) => yFor(p.price));

  const up = prices[n - 1] >= prices[0];
  const lineColor = up ? GREEN : RED;
  const areaColor = up ? AREA_GREEN : AREA_RED;

  // ── Gradient area fill (opaque near the line, fading to the bottom) ───────
  for (let x = xs[0]; x <= xs[n - 1]; x++) {
    let yLine: number;
    if (n === 1) {
      yLine = ys[0];
    } else {
      const f = (x - xs[0]) / (xs[n - 1] - xs[0]);
      const seg = f * (n - 1);
      const i = Math.min(Math.floor(seg), n - 2);
      const frac = seg - i;
      yLine = ys[i] + (ys[i + 1] - ys[i]) * frac;
    }
    const yl = Math.round(yLine);
    for (let y = yl; y <= chartBottom; y++) {
      const t = (y - yl) / Math.max(chartBottom - yl, 1);
      blendPx(png, x, y, areaColor, Math.round(120 * (1 - t)));
    }
  }

  // ── Line (2px) + points ────────────────────────────────────────────────────
  for (let i = 0; i < n - 1; i++) {
    const steps = Math.max(Math.abs(xs[i + 1] - xs[i]), Math.abs(ys[i + 1] - ys[i]), 1);
    for (let s = 0; s <= steps; s++) {
      const x = Math.round(xs[i] + ((xs[i + 1] - xs[i]) * s) / steps);
      const y = Math.round(ys[i] + ((ys[i + 1] - ys[i]) * s) / steps);
      fillRect(png, x - 1, y - 1, x + 1, y + 1, lineColor);
    }
  }
  for (let i = 0; i < n; i++) fillRect(png, xs[i] - 2, ys[i] - 2, xs[i] + 2, ys[i] + 2, lineColor);

  // ── Current price dashed line + tag ────────────────────────────────────────
  const lastY = ys[n - 1];
  for (let x = chartLeft; x <= chartRight; x += 7) {
    for (let dx = 0; dx < 4 && x + dx <= chartRight; dx++) setPx(png, x + dx, lastY, lineColor);
  }
  const nowLabel = fmtPrice(prices[n - 1]);
  fillRect(png, chartRight + 4, lastY - 6, chartRight + 4 + textWidth(nowLabel, 2) + 3, lastY + 6, lineColor);
  drawText(png, chartRight + 6, lastY - 5, nowLabel, [11, 14, 20, 255], 2);

  // ── Volume bars ────────────────────────────────────────────────────────────
  const vols = points.map((p) => p.volume || 0);
  const maxVol = Math.max(...vols, 0);
  const volTop = chartBottom + 6;
  const volBottom = H - 1 - PAD_BOTTOM;
  if (maxVol > 0) {
    const barW = Math.max(3, Math.floor((chartW / Math.max(n, 1)) * 0.5));
    points.forEach((p, i) => {
      if (!p.volume || p.volume <= 0) return;
      const bh = Math.max(2, Math.round((p.volume / maxVol) * (volBottom - volTop)));
      const bx = xs[i] - Math.floor(barW / 2);
      fillRect(png, bx, volBottom - bh, bx + barW, volBottom, up ? VOL_GREEN : VOL_RED);
    });
    // subtle volume baseline
    for (let x = chartLeft; x <= chartRight; x++) setPx(png, x, volBottom, GRID);
  }

  // ── Top labels: current price (left), % change (right) ────────────────────
  drawText(png, chartLeft, 6, nowLabel, lineColor, 2);
  if (n >= 2 && prices[0] > 0) {
    const pct = ((prices[n - 1] - prices[0]) / prices[0]) * 100;
    const label = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    drawText(png, W - 1 - PAD_SIDE - textWidth(label, 2), 6, label, lineColor, 2);
  }

  // ── Timeframe labels (bottom) ──────────────────────────────────────────────
  points.forEach((p, i) => {
    if (!p.label) return;
    const w = textWidth(p.label, 2);
    const lx = Math.max(chartLeft, Math.min(chartRight - w, xs[i] - Math.floor(w / 2)));
    drawText(png, lx, H - 1 - PAD_BOTTOM + 2, p.label, i === n - 1 ? lineColor : TEXT_DIM, 2);
  });

  return PNG.sync.write(png);
}

interface DexData {
  pairAddress: string | null;
  points: PricePoint[];
}

/**
 * Fetches the token's DexScreener data (most-liquid pair, price + volume) and
 * reconstructs up to 5 price points (24h → 6h → 1h → 5m → now).
 */
async function fetchDexData(mint: string): Promise<DexData> {
  try {
    const res = await fetchWithTimeout(`${DEXSCREENER_TOKEN_API}/${mint}`, 5000);
    if (!res.ok) return { pairAddress: null, points: [] };
    const data: any = await res.json();
    const pairs: any[] = data?.pairs || [];
    if (pairs.length === 0) return { pairAddress: null, points: [] };

    const pair = pairs.reduce((best: any, p: any) => {
      const bestLiq = Number(best?.liquidity?.usd) || 0;
      const pLiq = Number(p?.liquidity?.usd) || 0;
      return pLiq > bestLiq ? p : best;
    }, pairs[0]);

    const pairAddress: string | null = pair?.pairAddress || null;
    const now = Number(pair?.priceUsd);
    if (!isFinite(now) || now <= 0) return { pairAddress, points: [] };

    const pc = pair?.priceChange || {};
    const vol = pair?.volume || {};
    const nowMs = Date.now();
    const points: PricePoint[] = [];
    const windows: Array<[string, string, number]> = [
      ['h24', '24H', 24 * 3600 * 1000],
      ['h6', '6H', 6 * 3600 * 1000],
      ['h1', '1H', 3600 * 1000],
      ['m5', '5M', 5 * 60 * 1000],
    ];
    for (const [key, label, offsetMs] of windows) {
      const pct = Number(pc[key]);
      if (pc[key] == null || !isFinite(pct)) continue;
      const price = now / (1 + pct / 100);
      if (isFinite(price) && price > 0) {
        const v = Number(vol[key]);
        points.push({
          t: nowMs - offsetMs,
          price,
          label,
          volume: isFinite(v) && v > 0 ? v : undefined,
        });
      }
    }
    points.push({ t: nowMs, price: now, label: 'AHORA' });
    return { pairAddress, points };
  } catch (e: any) {
    logger.debug(`[FOMO_CHART] dex fetch failed for ${mint}: ${e.message}`);
    return { pairAddress: null, points: [] };
  }
}

class FomoChartService {
  private cache = new Map<string, { dex: DexData; buffer: Buffer | null; at: number }>();
  private readonly TTL_MS = 5 * 60 * 1000;
  private readonly MAX_CACHE = 50;

  private async getDexData(mint: string): Promise<DexData> {
    const hit = this.cache.get(mint);
    if (hit && Date.now() - hit.at < this.TTL_MS) return hit.dex;

    const dex = await fetchDexData(mint);
    if (this.cache.size >= this.MAX_CACHE) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
    }
    this.cache.set(mint, { dex, buffer: null, at: Date.now() });
    return dex;
  }

  /**
   * Returns a PNG thumbnail for the token, or null when no usable price data
   * is available (caller should fall back to a text-only alert).
   */
  public async getChartThumbnail(mint: string): Promise<Buffer | null> {
    const dex = await this.getDexData(mint);
    if (dex.points.length < 2) return null;

    const hit = this.cache.get(mint);
    if (hit && hit.buffer) return hit.buffer;

    const buffer = renderSparkline(dex.points);
    if (hit) hit.buffer = buffer;
    return buffer;
  }

  /**
   * Returns the most-liquid pair address (used to open the DexScreener chart
   * DIRECTLY via /solana/{pair}, skipping the token search/redirect page).
   */
  public async getPairAddress(mint: string): Promise<string | null> {
    return (await this.getDexData(mint)).pairAddress;
  }
}

export const fomoChartService = new FomoChartService();
