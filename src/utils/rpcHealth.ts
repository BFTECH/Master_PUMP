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
  name: 'RPC Público (Solana)',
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
export function getDelayRecommendation(err429Count: number, latencyMs: number | null): {
  label: string;
  minSec: number;
  maxSec: number;
  severity: 'ok' | 'warn' | 'critical';
} {
  // Slow RPC + no 429s yet: preemptive increase
  if (latencyMs !== null && latencyMs > 2000 && err429Count === 0) {
    return { label: '🐢 RPC lento — aumenta como precaución', minSec: 120, maxSec: 300, severity: 'warn' };
  }
  if (err429Count === 0) {
    return { label: '✅ Operando dentro de los límites', minSec: 60, maxSec: 120, severity: 'ok' };
  }
  if (err429Count <= 3) {
    return { label: '⚠️ Presión leve — ajuste moderado recomendado', minSec: 120, maxSec: 300, severity: 'warn' };
  }
  if (err429Count <= 8) {
    return { label: '🚨 Presión alta — aumenta el delay urgente', minSec: 300, maxSec: 600, severity: 'critical' };
  }
  // 9+
  return { label: '🔴 SOBRECARGA CRÍTICA — pausa o sube al máximo', minSec: 600, maxSec: 800, severity: 'critical' };
}

// ─── HELIUS CREDITS ───────────────────────────────────────────────────────────
let heliusCreditsCache: { remaining: number | null; used: number | null; cachedAt: number } = {
  remaining: null, used: null, cachedAt: 0,
};

export async function getHeliusCredits(): Promise<{ remaining: number | null; used: number | null }> {
  const CACHE_TTL = 3 * 60 * 1000;
  if (Date.now() - heliusCreditsCache.cachedAt < CACHE_TTL) {
    return { remaining: heliusCreditsCache.remaining, used: heliusCreditsCache.used };
  }

  const heliusUrl = process.env.HELIUS_RPC_URL || '';
  const apiKey = heliusUrl.split('api-key=')[1]?.split('&')[0];
  if (!apiKey) return { remaining: null, used: null };

  const endpoints = [
    `https://api.helius.xyz/v0/users/usage?api-key=${apiKey}`,
    `https://api.helius.xyz/v1/usage?api-key=${apiKey}`,
  ];

  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        console.log(`[HEALTH] Helius credits endpoint ${url} → HTTP ${res.status}`);
        continue;
      }
      const data = await res.json() as Record<string, unknown>;
      console.log('[HEALTH] Helius usage API response:', JSON.stringify(data));

      // Cover all known field names across Helius API versions
      const remaining =
        (data.remainingCredits as number) ??
        (data.remaining_credits as number) ??
        (data.creditsRemaining as number) ??
        (data.credits_remaining as number) ??
        (typeof data.remaining === 'number' ? data.remaining : null) ??
        null;
      const used =
        (data.usedCredits as number) ??
        (data.used_credits as number) ??
        (data.creditsUsed as number) ??
        (data.credits_used as number) ??
        (typeof data.used === 'number' ? data.used : null) ??
        null;

      if (remaining !== null || used !== null) {
        heliusCreditsCache = { remaining, used, cachedAt: Date.now() };
        return { remaining, used };
      }
    } catch (e) {
      console.log(`[HEALTH] Helius credits fetch error:`, e);
    }
  }

  return { remaining: null, used: null };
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
