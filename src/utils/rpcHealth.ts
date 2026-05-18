import { Connection } from '@solana/web3.js';

// ─── TYPES ────────────────────────────────────────────────────────────────────
export interface RpcStatus {
  name: string;
  url: string;
  latencyMs: number | null;
  status: 'ok' | 'slow' | 'down';
  errors429: number;       // Rolling 60s counter
  lastChecked: Date;
  blockHeight: number | null;
}

export interface WorkerStats {
  activeConcurrentSwaps: number;
  maxConcurrentSwaps: number;
  errors429Last60s: number;
}

// ─── SINGLETON STATE ─────────────────────────────────────────────────────────
let publicRpcStatus: RpcStatus = {
  name: 'RPC Público (Solana)',
  url: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  latencyMs: null,
  status: 'ok',
  errors429: 0,
  lastChecked: new Date(0),
  blockHeight: null,
};

let heliusRpcStatus: RpcStatus = {
  name: 'RPC Emergencia (Helius)',
  url: process.env.HELIUS_RPC_URL || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  latencyMs: null,
  status: 'ok',
  errors429: 0,
  lastChecked: new Date(0),
  blockHeight: null,
};

// Rolling 60-second 429 error window
const error429Timestamps: number[] = [];

// ─── GETTERS (for external modules) ──────────────────────────────────────────
export function getPublicRpcStatus(): RpcStatus { return publicRpcStatus; }
export function getHeliusRpcStatus(): RpcStatus { return heliusRpcStatus; }

export function getErrors429Last60s(): number {
  const now = Date.now();
  // Remove events older than 60s
  while (error429Timestamps.length > 0 && error429Timestamps[0] < now - 60000) {
    error429Timestamps.shift();
  }
  return error429Timestamps.length;
}

// ─── REGISTER A 429 ERROR (called from worker/bot when they hit rate limits) ──
export function register429Error(): void {
  error429Timestamps.push(Date.now());
}

// ─── HELIUS CREDITS (REST API call) ──────────────────────────────────────────
let heliusCreditsCache: { remaining: number | null; used: number | null; cachedAt: number } = {
  remaining: null,
  used: null,
  cachedAt: 0,
};

export async function getHeliusCredits(): Promise<{ remaining: number | null; used: number | null }> {
  const CACHE_TTL = 3 * 60 * 1000; // 3 min cache
  if (Date.now() - heliusCreditsCache.cachedAt < CACHE_TTL) {
    return { remaining: heliusCreditsCache.remaining, used: heliusCreditsCache.used };
  }

  const heliusUrl = process.env.HELIUS_RPC_URL || '';
  const apiKey = heliusUrl.split('api-key=')[1]?.split('&')[0];
  if (!apiKey) return { remaining: null, used: null };

  // Try the Helius dashboard API endpoint (v1 format used by the web dashboard)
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
      if (!res.ok) continue;
      const data = await res.json() as Record<string, unknown>;

      // Try multiple field name conventions Helius has used across versions
      const remaining =
        (data.remainingCredits as number) ??
        (data.remaining_credits as number) ??
        (data.creditsRemaining as number) ??
        null;
      const used =
        (data.usedCredits as number) ??
        (data.used_credits as number) ??
        (data.creditsUsed as number) ??
        null;

      if (remaining !== null || used !== null) {
        heliusCreditsCache = { remaining, used, cachedAt: Date.now() };
        return { remaining, used };
      }
    } catch {
      // Try next endpoint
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

// ─── CLASSIFY LATENCY ─────────────────────────────────────────────────────────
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
    errors429: getErrors429Last60s(),
    lastChecked: now,
  };

  heliusRpcStatus = {
    ...heliusRpcStatus,
    latencyMs: helResult?.latencyMs ?? null,
    blockHeight: helResult?.blockHeight ?? null,
    status: classifyLatency(helResult?.latencyMs ?? null),
    errors429: getErrors429Last60s(), // Both share the same 429 pool
    lastChecked: now,
  };
}

// ─── START BACKGROUND POLLING (call once at startup) ──────────────────────────
export function startRpcHealthPolling(
  onAlert?: (msg: string) => void,
  intervalMs = 30000
): void {
  const check = async () => {
    await refreshRpcHealth();

    if (!onAlert) return;

    // Alert: Public RPC down
    if (publicRpcStatus.status === 'down') {
      onAlert('🔴 *ALERTA RPC*\n\n❌ RPC Público está *caído o sin respuesta*.\n⚠️ El microtráfico puede estar fallando silenciosamente.');
    }
    // Alert: Public RPC slow
    else if (publicRpcStatus.status === 'slow') {
      onAlert(`⚠️ *ALERTA RPC*\n\n🐢 RPC Público lento: *${publicRpcStatus.latencyMs}ms*\nConsidera aumentar el delay del microtráfico.`);
    }

    // Alert: Helius down
    if (heliusRpcStatus.status === 'down') {
      onAlert('🔴 *ALERTA CRÍTICA*\n\n❌ RPC Helius (Emergencia) está *caído o sin respuesta*.\n🚨 La venta de emergencia podría *fallar*. Actúa de inmediato.');
    }

    // Alert: 429 storm (>5 errors in 60s)
    const err429 = getErrors429Last60s();
    if (err429 > 5) {
      onAlert(`🚨 *SOBRECARGA RPC*\n\n${err429} errores *429* detectados en los últimos 60s.\n⚙️ Aumenta el delay del microtráfico para proteger las operaciones.`);
    }

    // Alert: Helius credits low
    const credits = await getHeliusCredits();
    if (credits.remaining !== null && credits.remaining < 50000) {
      onAlert(`💸 *CRÉDITOS HELIUS BAJOS*\n\nQuedan *${credits.remaining.toLocaleString()}* créditos.\n⚠️ La venta de emergencia podría fallar si se agotan.`);
    }
  };

  // First check immediately
  check().catch(console.error);

  // Then poll on interval
  setInterval(() => check().catch(console.error), intervalMs);
}
