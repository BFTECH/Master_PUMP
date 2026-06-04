import { Connection } from '@solana/web3.js';
import SystemHealth from '../models/SystemHealth';
import { RpcPoolManager } from '../providers/RpcPoolManager';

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

let getblockRpcStatus: RpcStatus = {
  name: 'RPC GetBlock',
  url: process.env.GETBLOCK_RPC_URL || 'https://api.mainnet-beta.solana.com',
  latencyMs: null,
  status: 'ok',
  lastChecked: new Date(0),
  blockHeight: null,
};

let validationCloudRpcStatus: RpcStatus = {
  name: 'RPC ValidationCloud',
  url: process.env.VALIDATION_CLOUD_RPC_URL || 'https://api.mainnet-beta.solana.com',
  latencyMs: null,
  status: 'ok',
  lastChecked: new Date(0),
  blockHeight: null,
};

export function getPublicRpcStatus(): RpcStatus { return publicRpcStatus; }
export function getHeliusRpcStatus(): RpcStatus { return heliusRpcStatus; }
export function getGetblockRpcStatus(): RpcStatus { return getblockRpcStatus; }
export function getValidationCloudRpcStatus(): RpcStatus { return validationCloudRpcStatus; }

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
  // Polling these endpoints was causing HTTP 404 spam and event loop blockage.
  // We bypass the HTTP requests and just return the dashboard link.
  return { remaining: null, used: null, dashboardUrl: 'https://dashboard.helius.dev' };
}

// ─── PING A SINGLE RPC ────────────────────────────────────────────────────────
async function pingRpc(url: string): Promise<{ latencyMs: number; blockHeight: number } | null> {
  const start = Date.now();
  try {
    // Validate JSON-RPC response directly via fetch to detect invalid API keys
    // (e.g. Helius returns HTTP 200 with a JSON error body for invalid keys,
    //  which means getSlot() does NOT throw but data calls will fail with -32401)
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    const json = await res.json() as any;
    // If the JSON-RPC body contains an error (e.g. -32401 Invalid API key), treat as down
    if (json?.error) {
      console.warn(`[RPC Health] ${url} returned JSON-RPC error: ${json.error.message}`);
      return null;
    }
    const slot = json?.result;
    return { latencyMs: Date.now() - start, blockHeight: slot ?? 0 };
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
  const endpoints = RpcPoolManager.getEndpoints();
  
  // Ping all pool endpoints
  await Promise.all(
    endpoints.map(async (ep) => {
      const result = await pingRpc(ep.url);
      if (result) {
        ep.isUp = true;
        ep.latencyMs = result.latencyMs;
      } else {
        ep.isUp = false;
        ep.failureRate = 1.0;
      }
    })
  );

  // Consistency layer consensus & drift check
  const activeConnections = endpoints
    .filter(e => e.isUp && e.state !== 'QUARANTINED')
    .map(e => ({ name: e.name, connection: e.connection }));
  
  if (activeConnections.length > 0) {
    const { ConsistencyLayer } = await import('../providers/ConsistencyLayer');
    await ConsistencyLayer.resolveCanonicalSlot(activeConnections).catch(err => {
      console.error('[RPC Health] ConsistencyLayer failed:', err);
    });
  }

  const pubEp = endpoints.find(e => e.type === 'alchemy' || e.type === 'validationcloud') || endpoints[0];
  const helEp = endpoints.find(e => e.type === 'helius') || endpoints[0];
  const getblockEp = endpoints.find(e => e.type === 'getblock');
  const vcEp = endpoints.find(e => e.type === 'validationcloud');
  const now = new Date();

  if (pubEp) {
    publicRpcStatus = {
      name: `RPC Público (${pubEp.type})`,
      url: pubEp.url,
      latencyMs: pubEp.isUp ? pubEp.latencyMs : null,
      status: pubEp.isUp ? classifyLatency(pubEp.latencyMs) : 'down',
      lastChecked: now,
      blockHeight: null,
    };
  }

  if (helEp) {
    heliusRpcStatus = {
      name: 'RPC Emergencia (Helius)',
      url: helEp.url,
      latencyMs: helEp.isUp ? helEp.latencyMs : null,
      status: helEp.isUp ? classifyLatency(helEp.latencyMs) : 'down',
      lastChecked: now,
      blockHeight: null,
    };
  }

  if (getblockEp) {
    getblockRpcStatus = {
      name: 'RPC GetBlock',
      url: getblockEp.url,
      latencyMs: getblockEp.isUp ? getblockEp.latencyMs : null,
      status: getblockEp.isUp ? classifyLatency(getblockEp.latencyMs) : 'down',
      lastChecked: now,
      blockHeight: null,
    };
  }

  if (vcEp) {
    validationCloudRpcStatus = {
      name: 'RPC ValidationCloud',
      url: vcEp.url,
      latencyMs: vcEp.isUp ? vcEp.latencyMs : null,
      status: vcEp.isUp ? classifyLatency(vcEp.latencyMs) : 'down',
      lastChecked: now,
      blockHeight: null,
    };
  }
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

// ─── RPC BUDGET MANAGER (integrated — no standalone module needed) ─────────────
// These functions replace the standalone rpcBudgetManager.ts to avoid
// fragmenting RPC state across multiple modules.

/** Thresholds */
const CIRCUIT_BREAKER_THRESHOLD = 8;  // 429 errors in last 60s → hard pause
const CIRCUIT_BREAKER_PAUSE_MS  = 15000; // pause duration before retry

/**
 * Returns true when the public RPC is healthy enough for normal buy operations:
 *  - status is 'ok' or 'slow' (not 'down')
 *  - latency < 2000ms
 *  - fewer than 3 errors 429 in the last 60s
 */
export async function isRpcHealthy(): Promise<boolean> {
  const status = getPublicRpcStatus();
  if (status.status === 'down') return false;
  if (status.latencyMs !== null && status.latencyMs > 2000) return false;
  const err429 = await getErrors429Last60s();
  return err429 < 3;
}

// ─── CENTRAL RPC MANAGER (TOKEN BUCKET RATE LIMITER & QUEUE) ─────────────────
// Allows global rate limiting of heavy RPC calls (like getMultipleAccountsInfo)
// to prevent 429s and public RPC degradation under load.

class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  
  constructor(public maxTokens: number, public refillRatePerSec: number) {
    this.tokens = maxTokens;
    this.lastRefill = Date.now();
  }

  private refill() {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefill) / 1000;
    const added = elapsedSec * this.refillRatePerSec;
    this.tokens = Math.min(this.maxTokens, this.tokens + added);
    this.lastRefill = now;
  }

  public async acquire(tokensNeeded = 1): Promise<void> {
    while (true) {
      this.refill();
      if (this.tokens >= tokensNeeded) {
        this.tokens -= tokensNeeded;
        return;
      }
      // Wait roughly the time needed to get enough tokens
      const deficit = tokensNeeded - this.tokens;
      const waitMs = (deficit / this.refillRatePerSec) * 1000;
      await new Promise(r => setTimeout(r, Math.max(waitMs, 50)));
    }
  }
}

// Global Bucket: Max 12 burst, 8 req/sec sustained (safe for public RPCs)
const globalRpcBucket = new TokenBucket(12, 8);

/**
 * Acquires a slot to execute a swap transaction.
 * - Uses the global Token Bucket rate limiter (8 req/s)
 * - If errors 429 >= CIRCUIT_BREAKER_THRESHOLD → waits CIRCUIT_BREAKER_PAUSE_MS (circuit breaker)
 * - If errors 429 > 0 but < threshold → applies a proportional soft delay
 * Throws if the RPC is completely down.
 */
export async function acquireExecutionSlot(): Promise<void> {
  const status = getPublicRpcStatus();
  if (status.status === 'down') {
    throw new Error('RPC público caído. No se pueden ejecutar transacciones de compra ahora.');
  }

  const err429 = await getErrors429Last60s();

  if (err429 >= CIRCUIT_BREAKER_THRESHOLD) {
    // Hard circuit breaker — wait before allowing any further tx
    console.warn(`[RPC_BUDGET] Circuit breaker activo (${err429} errores 429). Pausando ${CIRCUIT_BREAKER_PAUSE_MS / 1000}s...`);
    await new Promise(r => setTimeout(r, CIRCUIT_BREAKER_PAUSE_MS));
  } else if (err429 > 0) {
    // Soft throttle: linear backoff proportional to error count
    const softDelay = err429 * 500; // 500ms per error, max ~3500ms before circuit breaker
    await new Promise(r => setTimeout(r, softDelay));
  }

  // Rate Limiter: consume 1 token per transaction
  await globalRpcBucket.acquire(1);
}

/**
 * Returns the recommended delay in ms before the next wave based on RPC health.
 * Used by the wave scheduler to adapt pacing in real time.
 */
export async function adaptiveDelay(): Promise<number> {
  const healthy = await isRpcHealthy();
  if (healthy) {
    // 1–3s range when RPC is clean
    return 1000 + Math.floor(Math.random() * 2000);
  }
  // 5–10s when degraded
  return 5000 + Math.floor(Math.random() * 5000);
}

/**
 * Convenience wrapper to record a 429 error from within the entry engine.
 * Delegates to the existing register429Error() function.
 */
export { register429Error as report429 };

// ─── QUEUE SYSTEM ─────────────────────────────────────────────────────────────

interface QueuedRequest<T> {
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  priority: 'high' | 'normal';
}

const rpcQueue: QueuedRequest<any>[] = [];
let activeCount = 0;
const MAX_CONCURRENT_RPC = 8;

async function processQueue() {
  if (activeCount >= MAX_CONCURRENT_RPC || rpcQueue.length === 0) return;

  while (rpcQueue.length > 0 && activeCount < MAX_CONCURRENT_RPC) {
    // Sort to ensure 'high' priority requests run first
    rpcQueue.sort((a, b) => (a.priority === 'high' ? -1 : 1) - (b.priority === 'high' ? -1 : 1));
    const req = rpcQueue.shift()!;
    activeCount++;

    // Execute the task in the background
    (async () => {
      try {
        // 1. Wait for rate limiter token
        await globalRpcBucket.acquire(1);

        // 2. Wait for circuit breaker if degraded
        const err429 = await getErrors429Last60s();
        if (err429 >= CIRCUIT_BREAKER_THRESHOLD) {
          await new Promise(r => setTimeout(r, CIRCUIT_BREAKER_PAUSE_MS));
        } else if (err429 > 0) {
          await new Promise(r => setTimeout(r, err429 * 500));
        }

        // 3. Execute
        const result = await req.task();
        req.resolve(result);
      } catch (err: any) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (errMsg.includes('429') || errMsg.includes('Too Many')) {
          await register429Error().catch(() => {});
        }
        req.reject(err);
      } finally {
        activeCount--;
        // Trigger queue processing again for next tasks
        processQueue().catch(console.error);
      }
    })();
  }
}

/**
 * Enqueues an RPC request through the global rate limiter and circuit breaker.
 * Supports exponential backoff internally if requested.
 */
export function enqueueRpcRequest<T>(task: () => Promise<T>, priority: 'high' | 'normal' = 'normal'): Promise<T> {
  return new Promise((resolve, reject) => {
    rpcQueue.push({ task, resolve, reject, priority });
    processQueue().catch(console.error);
  });
}

// ─── SHARED BLOCKHASH POOL ──────────────────────────────────────────────────
interface BlockhashEntry {
  blockhash: string;
  lastValidBlockHeight: number;
  fetchedAt: number;
  usageCount: number;
}

const blockhashPool: BlockhashEntry[] = [];
const MAX_BLOCKHASH_USAGE = 25;
const MAX_BLOCKHASH_AGE_MS = 6000;

export async function getSharedBlockhash(rpc: Connection): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  const now = Date.now();
  for (let i = blockhashPool.length - 1; i >= 0; i--) {
    const entry = blockhashPool[i];
    if (now - entry.fetchedAt > MAX_BLOCKHASH_AGE_MS || entry.usageCount >= MAX_BLOCKHASH_USAGE) {
      blockhashPool.splice(i, 1);
    }
  }
  if (blockhashPool.length > 0) {
    blockhashPool.sort((a, b) => a.usageCount - b.usageCount);
    blockhashPool[0].usageCount++;
    return {
      blockhash: blockhashPool[0].blockhash,
      lastValidBlockHeight: blockhashPool[0].lastValidBlockHeight,
    };
  }
  // Use enqueueRpcRequest to protect the RPC
  const bh = await enqueueRpcRequest(() => rpc.getLatestBlockhash('confirmed'), 'high');
  const newEntry: BlockhashEntry = {
    blockhash: bh.blockhash,
    lastValidBlockHeight: bh.lastValidBlockHeight,
    fetchedAt: Date.now(),
    usageCount: 1,
  };
  blockhashPool.push(newEntry);
  return {
    blockhash: bh.blockhash,
    lastValidBlockHeight: bh.lastValidBlockHeight,
  };
}
