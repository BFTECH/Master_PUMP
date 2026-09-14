/**
 * kolscan-trades.js — Ingestor de trades en tiempo real para Master PUMP
 * ======================================================================
 * 1. Carga las wallets activas de Kolscan (kolscan_active_wallets.json).
 * 2. Se conecta al stream en tiempo real de trades (PumpPortal WebSocket).
 * 3. Incorpora una cola acotada en memoria (BoundedQueue max 500) y deduplicación por firma.
 * 4. Despacha los eventos BUY a http://127.0.0.1:3005/api/fomo/trade-event.
 * 5. Mantiene métricas de latencia, trades descartados y procesados.
 *
 * Consumo de RAM: < 35 MB.
 * Consumo de RPCs: 0 llamadas RPC.
 */

const WebSocket = require('ws');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const ACTIVE_WALLETS_PATH = path.join(__dirname, '..', 'kolscan_active_wallets.json');
const LOCAL_API = process.env.FOMO_LOCAL_API || 'http://127.0.0.1:3005';
const PUMPPORTAL_WS_URL = process.env.PUMPPORTAL_WS_URL || 'wss://pumpportal.fun/api/data';
const MAX_QUEUE_SIZE = 500;
const DEDUP_CACHE_SIZE = 5000;

class KolscanTradeIngestor {
  constructor() {
    this.activeWallets = new Map(); // wallet -> kolInfo
    this.subscribedWallets = new Set(); // wallets currently subscribed in PumpPortal
    this.seenSignatures = new Set();
    this.signatureOrder = [];
    this.queue = [];
    this.isProcessingQueue = false;
    this.ws = null;
    this.wsReconnectTimer = null;
    this.reconnectAttempts = 0;
    this.isConnected = false;
    this.isAlive = true;
    this.pingInterval = null;
    this.lastConnectedAt = null;
    this.lastEventAt = null;
    this.metrics = {
      received: 0,
      emitted: 0,
      duplicates: 0,
      postErrors: 0,
      queueDrops: 0,
      lastLatencyMs: null,
      avgLatencyMs: 0,
      latencyCount: 0
    };
  }

  loadActiveWallets() {
    try {
      if (!fs.existsSync(ACTIVE_WALLETS_PATH)) {
        console.warn(`[KOLSCAN_TRADES] Active wallets file not found at ${ACTIVE_WALLETS_PATH}. Waiting for leaderboard sync...`);
        return;
      }
      const data = JSON.parse(fs.readFileSync(ACTIVE_WALLETS_PATH, 'utf8'));
      if (Array.isArray(data.wallets)) {
        this.activeWallets.clear();
        for (const w of data.wallets) {
          this.activeWallets.set(w.wallet, w);
        }
        console.log(`[KOLSCAN_TRADES] Loaded ${this.activeWallets.size} active wallets from ${ACTIVE_WALLETS_PATH}`);

        // Sincronizar diferencial de suscripciones en vivo si el WebSocket ya está conectado
        this.syncSubscriptionsDiff();
      }
    } catch (err) {
      console.error(`[KOLSCAN_TRADES] Error loading active wallets:`, err.message);
    }
  }

  syncSubscriptionsDiff() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const currentKeys = Array.from(this.activeWallets.keys());
    const toSubscribe = currentKeys.filter(k => !this.subscribedWallets.has(k));
    const toUnsubscribe = Array.from(this.subscribedWallets).filter(k => !this.activeWallets.has(k));

    if (toSubscribe.length > 0) {
      this.ws.send(JSON.stringify({
        method: 'subscribeAccountTrade',
        keys: toSubscribe
      }));
      for (const k of toSubscribe) this.subscribedWallets.add(k);
      console.log(`[KOLSCAN_TRADES] Subscribed ${toSubscribe.length} newly discovered KOL wallets to live trades.`);
    }

    if (toUnsubscribe.length > 0) {
      this.ws.send(JSON.stringify({
        method: 'unsubscribeAccountTrade',
        keys: toUnsubscribe
      }));
      for (const k of toUnsubscribe) this.subscribedWallets.delete(k);
      console.log(`[KOLSCAN_TRADES] Unsubscribed ${toUnsubscribe.length} inactive KOL wallets.`);
    }
  }

  start() {
    console.log('══════════════════════════════════════════════');
    console.log(' Kolscan Realtime Trade Ingestor');
    console.log('══════════════════════════════════════════════');
    this.loadActiveWallets();

    // Refrescar wallets en memoria cada 5 minutos
    setInterval(() => this.loadActiveWallets(), 5 * 60 * 1000);

    // Iniciar conexión WebSocket
    this.connectWebSocket();

    // Iniciar despachador de la cola
    setInterval(() => this.processQueue(), 50);

    // Logging de salud y métricas cada 60 segundos
    setInterval(() => {
      const timeSinceEventSec = this.lastEventAt ? Math.round((Date.now() - this.lastEventAt) / 1000) : 'none';
      const latencyStr = this.metrics.avgLatencyMs > 0 ? `${this.metrics.avgLatencyMs}ms` : 'N/A';
      console.log(`[KOLSCAN_TRADES] Health: ws=${this.isConnected ? 'ONLINE' : 'OFFLINE'} | wallets=${this.activeWallets.size} | subbed=${this.subscribedWallets.size} | lastEvent=${timeSinceEventSec}s ago | avgLatency=${latencyStr}`);
      console.log(`[KOLSCAN_TRADES] Stats: recv=${this.metrics.received}, emit=${this.metrics.emitted}, dedup=${this.metrics.duplicates}, drops=${this.metrics.queueDrops}, err=${this.metrics.postErrors}, qLen=${this.queue.length}`);

      if (this.isConnected && this.activeWallets.size > 0 && this.lastEventAt && (Date.now() - this.lastEventAt > 10 * 60 * 1000)) {
        console.warn(`[KOLSCAN_TRADES] [HEALTH_WARN] No trade events received in the last 10 minutes despite active WS connection.`);
      }
    }, 60000);
  }

  connectWebSocket() {
    if (this.ws) {
      try { this.ws.terminate(); } catch (_) {}
      this.ws = null;
    }

    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }

    console.log(`[KOLSCAN_TRADES] Connecting to WebSocket: ${PUMPPORTAL_WS_URL}...`);
    this.ws = new WebSocket(PUMPPORTAL_WS_URL);

    this.ws.on('open', () => {
      this.isConnected = true;
      this.isAlive = true;
      this.lastConnectedAt = Date.now();
      console.log(`[KOLSCAN_TRADES] WebSocket connected! Subscribing to tracked wallets...`);
      this.reconnectAttempts = 0;
      this.subscribeTrackedWallets();
    });

    this.ws.on('pong', () => {
      this.isAlive = true;
    });

    // Keepalive Ping/Pong cada 30s para evitar conexiones zombie silenciosas
    this.pingInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        if (this.isAlive === false) {
          console.warn('[KOLSCAN_TRADES] Heartbeat failed (zombie socket). Terminating to force clean reconnect...');
          this.ws.terminate();
          return;
        }
        this.isAlive = false;
        try {
          this.ws.ping();
        } catch (_) {}
      }
    }, 30000);

    this.ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        this.handleMessage(msg);
      } catch (err) {
        console.error(`[KOLSCAN_TRADES] Error parsing WS message:`, err.message);
      }
    });

    this.ws.on('error', (err) => {
      this.isConnected = false;
      this.isAlive = false;
      console.error(`[KOLSCAN_TRADES] WebSocket error:`, err.message);
    });

    this.ws.on('close', (code, reason) => {
      this.isConnected = false;
      this.isAlive = false;
      if (this.pingInterval) {
        clearInterval(this.pingInterval);
        this.pingInterval = null;
      }
      console.warn(`[KOLSCAN_TRADES] WebSocket closed (code=${code}). Reconnecting...`);
      this.scheduleReconnect();
    });
  }

  subscribeTrackedWallets() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const walletKeys = Array.from(this.activeWallets.keys());
    if (walletKeys.length === 0) {
      console.warn(`[KOLSCAN_TRADES] No tracked wallets to subscribe yet.`);
      return;
    }

    this.subscribedWallets.clear();
    const payload = {
      method: 'subscribeAccountTrade',
      keys: walletKeys
    };
    this.ws.send(JSON.stringify(payload));
    for (const k of walletKeys) {
      this.subscribedWallets.add(k);
    }
    console.log(`[KOLSCAN_TRADES] Subscribed ${walletKeys.length} KOL wallets to real-time trades.`);
  }

  scheduleReconnect() {
    if (this.wsReconnectTimer) return;
    const baseDelay = Math.min(30000, 1000 * Math.pow(1.5, this.reconnectAttempts));
    const jitter = Math.floor(Math.random() * 1000);
    const delay = baseDelay + jitter;
    this.reconnectAttempts++;
    console.log(`[KOLSCAN_TRADES] Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${this.reconnectAttempts})...`);
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      this.connectWebSocket();
    }, delay);
  }

  handleMessage(msg) {
    // Estructura esperada de PumpPortal Trade:
    // { txType: 'buy'|'sell', mint: '...', traderPublicKey: '...', solAmount: 1.5, tokenAmount: 100000, signature: '...', timestamp: ... }
    if (!msg || !msg.txType || !msg.traderPublicKey || !msg.mint) return;

    const receivedAt = Date.now();
    this.metrics.received++;

    const traderWallet = msg.traderPublicKey;
    const kolInfo = this.activeWallets.get(traderWallet);

    // Si la wallet no está en nuestra lista de KOLs calificados, descartar
    if (!kolInfo) return;

    // BUG-12 FIX: lastEventAt reflects verified KOL events only
    this.lastEventAt = receivedAt;

    // Solo nos interesan eventos de COMPRA (BUY)
    const isBuy = msg.txType.toLowerCase() === 'buy';
    if (!isBuy) return;

    // BUG-13 FIX: Normalizar timestamp en caso de venir en segundos vs milisegundos
    let txTime = null;
    if (msg.timestamp) {
      const rawTs = Number(msg.timestamp);
      if (!isNaN(rawTs) && rawTs > 0) {
        txTime = rawTs < 1e12 ? rawTs * 1000 : rawTs;
      } else {
        const parsed = new Date(msg.timestamp).getTime();
        if (!isNaN(parsed) && parsed > 0) {
          txTime = parsed < 1e12 ? parsed * 1000 : parsed;
        }
      }
    } else if (msg.blockTime) {
      const rawBt = Number(msg.blockTime);
      if (!isNaN(rawBt) && rawBt > 0) {
        txTime = rawBt < 1e12 ? rawBt * 1000 : rawBt;
      }
    }

    let latencyMs = null;
    if (txTime && !isNaN(txTime) && txTime <= receivedAt) {
      latencyMs = Math.max(0, receivedAt - txTime);
      this.metrics.lastLatencyMs = latencyMs;
      this.metrics.latencyCount++;
      this.metrics.avgLatencyMs = Math.round(
        this.metrics.avgLatencyMs === 0 ? latencyMs : (this.metrics.avgLatencyMs * 0.8 + latencyMs * 0.2)
      );
    }

    const solAmount = Number(msg.solAmount || msg.vSolIn || 0) || 0;
    const tokenAmount = Number(msg.tokenAmount || msg.vTokensIn || 0) || 0;

    // BUG-14 FIX: Deterministic signature fallback based on trader, mint, amount, and block/time window
    const blockRef = txTime ? Math.floor(txTime / 1000) : Math.floor(receivedAt / 15000);
    const signature = msg.signature || `${traderWallet}_${msg.mint}_${solAmount}_${blockRef}`;

    // Deduplicación en memoria
    if (this.seenSignatures.has(signature)) {
      this.metrics.duplicates++;
      return;
    }

    this.recordSignature(signature);

    const swapPayload = {
      fomoHandle: kolInfo.handle,
      detectedAt: new Date(receivedAt).toISOString(),
      tier: kolInfo.tier || 'SMART_MONEY',
      rank: kolInfo.rank || 99,
      data: {
        responseObject: {
          swaps: [
            {
              id: signature,
              address: traderWallet,
              inTokenAddress: 'So11111111111111111111111111111111111111112', // SOL
              inAmount: Math.round(solAmount * 1e9),
              inHumanAmount: solAmount,
              outTokenAddress: msg.mint,
              outAmount: Math.round(tokenAmount),
              outHumanAmount: tokenAmount,
              provider: 'kolscan',
              createdAt: new Date(receivedAt),
              inNetworkId: 1399811149,
              outNetworkId: 1399811149,
              rawSwap: {
                signature: signature,
                kolRank: kolInfo.rank,
                kolName: kolInfo.displayName,
                winRate: kolInfo.winRate,
                profitSol: kolInfo.profitSol,
                ingestLatencyMs: latencyMs
              }
            }
          ]
        }
      }
    };

    this.enqueue(swapPayload);
  }

  recordSignature(sig) {
    this.seenSignatures.add(sig);
    this.signatureOrder.push(sig);
    if (this.signatureOrder.length > DEDUP_CACHE_SIZE) {
      const oldest = this.signatureOrder.shift();
      this.seenSignatures.delete(oldest);
    }
  }

  enqueue(item) {
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      this.metrics.queueDrops++;
      this.queue.shift(); // Descartar el más antiguo (FIFO drop) sin bloquear ni fugar RAM
      console.warn(`[KOLSCAN_TRADES] [QUEUE_OVERFLOW] Queue full (${MAX_QUEUE_SIZE}). Dropped oldest trade. Total drops: ${this.metrics.queueDrops}`);
    }
    this.queue.push(item);
  }

  async processQueue() {
    if (this.isProcessingQueue || this.queue.length === 0) return;
    this.isProcessingQueue = true;

    try {
      while (this.queue.length > 0) {
        const item = this.queue[0];
        try {
          await axios.post(`${LOCAL_API}/api/fomo/trade-event`, item, {
            timeout: 5000,
            headers: { 'Content-Type': 'application/json' }
          });
          this.metrics.emitted++;
          this.queue.shift(); // Desencolar con éxito
        } catch (postErr) {
          this.metrics.postErrors++;
          console.error(`[KOLSCAN_TRADES] Failed POST to ${LOCAL_API}:`, postErr.message);
          // Si el servidor local no responde, pausar 500ms antes de reintentar
          await new Promise(r => setTimeout(r, 500));
          break;
        }
      }
    } finally {
      this.isProcessingQueue = false;
    }
  }
}

const ingestor = new KolscanTradeIngestor();
ingestor.start();

process.on('SIGINT', () => {
  console.log('[KOLSCAN_TRADES] Stopping ingestor...');
  process.exit(0);
});
process.on('SIGTERM', () => {
  console.log('[KOLSCAN_TRADES] Terminating ingestor...');
  process.exit(0);
});
