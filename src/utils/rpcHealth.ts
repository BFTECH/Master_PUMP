import { Connection } from '@solana/web3.js';
import SystemHealth from '../models/SystemHealth';

// ─── TYPES ────────────────────────────────────────────────────────────────────
export interface RpcStatus {
  name: string;
  url: string;
  latencyMs: number | null;
  status: 'ok' | 'slow' | 'down';
  lastChecked: Date;
  blockHeight: number | null;
}

// ─── SINGLETON STATE (latency data — local to each process) ───────────────────
let publicRpcStatus: RpcStatus = {
  name: 'RPC Público (Alchemy)',
  url: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  latencyMs: null,
  status: 'ok',
  lastChecked: new Date(0),
  blockHeight: null,
};

let heliusRpcStatus: RpcStatus = {
  name: 'RPC Emergencia (Helius)',
  url: process.env.HELIUS_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  latencyMs: null,
  status: 'ok',
  lastChecked: new Date(0),
  blockHeight: null,
};

export function getPublicRpcStatus(): RpcStatus { return publicRpcStatus; }
export function getHeliusRpcStatus(): RpcStatus { return heliusRpcStatus; }

// ─── 429 COUNTER — SHARED VIA MONGODB ────────────────────────────────────────
// Worker writes; Bot reads. Both see the same data.
export async function register429Error(): Promise<void> {
  const now = Date.now();
  const cutoff = now - 60000; // keep only last 60s
  try {
    await SystemHealth.updateOne(
      { key: 'main' },
      {
        $push: { errors429Timestamps: now },
        $set: { updatedAt: new Date() },
        // Pull stale entries (older than 60s) in the same atomic update
      },
      { upsert: true }
    );
    // Cleanup old entries asynchronously
    await SystemHealth.updateOne(
      { key: 'main' },
      { $pull: { errors429Timestamps: { $lt: cutoff } } as any }
    );
  } catch (e) {
    console.error('[HEALTH] MongoDB 429 write error:', e);
  }
}

export async function getErrors429Last60s(): Promise<number> {
  try {
    const cutoff = Date.now() - 60000;
    const doc = await SystemHealth.findOne({ key: 'main' }).lean();
    if (!doc) return 0;
    const timestamps = (doc.errors429Timestamps as number[]) || [];
    return timestamps.filter((t: number) => t > cutoff).length;
  } catch {
    return 0;
  }
}

// ─── DELAY RECOMMENDATION ENGINE ─────────────────────────────────────────────
// Ranges MUST match the exact presets available in the bot dashboard.
export function getDelayRecommendation(err429Count: number, latencyMs: number | null): {
  label: string;
  buttonLabel: string; // Exact button name visible in dashboard
  minSec: number;
  maxSec: number;
  severity: 'ok' | 'warn' | 'critical';
} {
  // RPC lento sin errores aún: prevención
  if (latencyMs !== null && latencyMs > 2000 && err429Count === 0) {
    return { label: '🐢 RPC lento, ajusta como precaución', buttonLabel: '⏱️ 120-300s (Seguro)', minSec: 120, maxSec: 300, severity: 'warn' };
  }
  // 0 errores: operación normal
  if (err429Count === 0) {
    return { label: '✅ Dentro del límite — delay actual es óptimo', buttonLabel: '⏱️ 60-120s (RPC Público)', minSec: 60, maxSec: 120, severity: 'ok' };
  }
  // 1–3: presión leve
  if (err429Count <= 3) {
    return { label: '⚠️ Presión leve — sube al preset Seguro', buttonLabel: '⏱️ 120-300s (Seguro)', minSec: 120, maxSec: 300, severity: 'warn' };
  }
  // 4–8: presión alta
  if (err429Count <= 8) {
    return { label: '🚨 Sobrecarga — usa el preset Sobrecarga', buttonLabel: '⏱️ 300-600s (Sobrecarga)', minSec: 300, maxSec: 600, severity: 'critical' };
  }
  // 9+: crítico
  return { label: '🔴 CRÍTICO — usa el preset de emergencia máximo', buttonLabel: '⏱️ 600-800s (Crítico)', minSec: 600, maxSec: 800, severity: 'critical' };
}

// ─── HELIUS CREDITS ───────────────────────────────────────────────────────────
let heliusCreditsCache: { remaining: number | null; used: number | null; cachedAt: number } = {
  remaining: null, used: null, cachedAt: 0,
};

export async function getHeliusCredits(): Promise<{ remaining: number | null; used: number | null; dashboardUrl: string }> {
  const CACHE_TTL = 3 * 60 * 1000;
  if (Date.now() - heliusCreditsCache.cachedAt < CACHE_TTL) {
    return { remaining: heliusCreditsCache.remaining, used: heliusCreditsCache.used, dashboardUrl: 'https://dashboard.helius.dev' };
  }

  const heliusUrl = process.env.HELIUS_RPC_URL || '';
  const apiKey = heliusUrl.split('api-key=')[1]?.split('&')[0];
  if (!apiKey) return { remaining: null, used: null, dashboardUrl: 'https://dashboard.helius.dev' };

  // Helius does NOT expose a public REST endpoint for credit balance as of 2026.
  // We try 3 known patterns — if all fail, we fall back to showing the dashboard link.
  const attempts = [
    `https://api.helius.xyz/v0/users/usage?api-key=${apiKey}`,
    `https://api.helius.xyz/v0/api-keys/${apiKey}/usage`,
    `https://api.helius.xyz/v1/usage?api-key=${apiKey}`,
  ];

  for (const url of attempts) {
    try {
      const res = await fetch(url, {
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        signal: AbortSignal.timeout(6000),
      });
      console.log(`[HEALTH] Helius credits ${url} → HTTP ${res.status}`);
      if (!res.ok) continue;

      const text = await res.text();
      console.log('[HEALTH] Helius credits body:', text.slice(0, 400));
      const data = JSON.parse(text) as Record<string, unknown>;

      const remaining =
        (typeof data.remainingCredits === 'number' ? data.remainingCredits : null) ??
        (typeof data.remaining_credits === 'number' ? data.remaining_credits : null) ??
        (typeof data.creditsRemaining === 'number' ? data.creditsRemaining : null) ??
        (typeof data.remaining === 'number' ? data.remaining : null) ??
        null;
      const used =
        (typeof data.usedCredits === 'number' ? data.usedCredits : null) ??
        (typeof data.used_credits === 'number' ? data.used_credits : null) ??
        (typeof data.creditsUsed === 'number' ? data.creditsUsed : null) ??
        (typeof data.used === 'number' ? data.used : null) ??
        null;

      if (remaining !== null || used !== null) {
        heliusCreditsCache = { remaining, used, cachedAt: Date.now() };
        return { remaining, used, dashboardUrl: 'https://dashboard.helius.dev' };
      }
    } catch (e) {
      console.log(`[HEALTH] Helius credits error:`, String(e).slice(0, 80));
    }
  }

  return { remaining: null, used: null, dashboardUrl: 'https://dashboard.helius.dev' };
}

// ─── PING A SINGLE RPC ────────────────────────────────────────────────────────
async function pingRpc(url: string): Promise<{ latencyMs: number; blockHeight: number } | null> {
  const conn = new Connection(url, 'confirmed');
  const start = Date.now();
  try {
    const slot = await Promise.race([
      conn.getSlot(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
    ]);
    return { latencyMs: Date.now() - start, blockHeight: slot as number };
  } catch {
    return null;
  }
}

function classifyLatency(ms: number | null): 'ok' | 'slow' | 'down' {
  if (ms === null) return 'down';
  if (ms > 3000) return 'slow';
  return 'ok';
}

// ─── MAIN HEALTH CHECK LOOP ───────────────────────────────────────────────────
export async function refreshRpcHealth(): Promise<void> {
  const [pubResult, helResult] = await Promise.all([
    pingRpc(publicRpcStatus.url),
    pingRpc(heliusRpcStatus.url),
  ]);

  const now = new Date();

  publicRpcStatus = {
    ...publicRpcStatus,
    latencyMs: pubResult?.latencyMs ?? null,
    blockHeight: pubResult?.blockHeight ?? null,
    status: classifyLatency(pubResult?.latencyMs ?? null),
    lastChecked: now,
  };

  heliusRpcStatus = {
    ...heliusRpcStatus,
    latencyMs: helResult?.latencyMs ?? null,
    blockHeight: helResult?.blockHeight ?? null,
    status: classifyLatency(helResult?.latencyMs ?? null),
    lastChecked: now,
  };
}

// ─── START BACKGROUND POLLING ─────────────────────────────────────────────────
export function startRpcHealthPolling(
  onAlert?: (msg: string) => void,
  intervalMs = 30000
): void {
  const check = async () => {
    await refreshRpcHealth();
    if (!onAlert) return;

    const err429 = await getErrors429Last60s();
    const rec = getDelayRecommendation(err429, publicRpcStatus.latencyMs);

    // Alert: Public RPC down
    if (publicRpcStatus.status === 'down') {
      onAlert(
        `🔴 *ALERTA RPC*\n\n` +
        `❌ RPC Público está *caído o sin respuesta*.\n` +
        `🔧 Acción: Pausa el microtráfico hasta que se recupere.`
      );
    } else if (publicRpcStatus.status === 'slow') {
      onAlert(
        `🟡 *ALERTA RPC — Nodo lento*\n\n` +
        `🐢 Latencia: *${publicRpcStatus.latencyMs}ms* (límite normal: 3000ms)\n` +
        `🔧 Recomendación: Sube el delay a *${rec.minSec}s – ${rec.maxSec}s*`
      );
    }

    // Alert: Helius down
    if (heliusRpcStatus.status === 'down') {
      onAlert(
        `🔴 *ALERTA CRÍTICA — Helius caído*\n\n` +
        `❌ El RPC de emergencia (Helius) *no responde*.\n` +
        `🚨 La venta de emergencia podría *fallar*. Actúa de inmediato.`
      );
    }

    // Alert: 429 storm — with concrete delay recommendation
    if (err429 > 5) {
      onAlert(
        `🚨 *SOBRECARGA RPC*\n\n` +
        `📊 *${err429}* errores 429 en los últimos 60s\n` +
        `${rec.label}\n\n` +
        `🔧 *Acción inmediata:*\n` +
        `Ajusta el delay del microtráfico a:\n` +
        `   ⏱️ Mínimo: *${rec.minSec}s*\n` +
        `   ⏱️ Máximo: *${rec.maxSec}s*\n\n` +
        `Presiona /dashboard → Configurar Microtráfico para ajustar.`
      );
    } else if (err429 > 0 && err429 <= 5) {
      // Soft warning — don't flood, only alert once per 5 minutes
      // (handled by the interval itself)
    }

    // Alert: Helius credits low
    const credits = await getHeliusCredits();
    if (credits.remaining !== null && credits.remaining < 50000) {
      onAlert(
        `💸 *CRÉDITOS HELIUS BAJOS*\n\n` +
        `Quedan *${credits.remaining.toLocaleString()}* créditos.\n` +
        `⚠️ La venta de emergencia podría fallar si se agotan.\n` +
        `Recarga en: https://www.helius.dev/`
      );
    }
  };

  check().catch(console.error);
  setInterval(() => check().catch(console.error), intervalMs);
}
