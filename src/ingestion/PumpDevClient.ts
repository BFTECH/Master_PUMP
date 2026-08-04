import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';
import { config } from '../shared/config';
import { EventNormalizer } from './EventNormalizer';
import { PumpDevHealthState } from './types';
import { HealthMonitor } from '../shared/HealthMonitor';

export class PumpDevClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private errorCount = 0;
  private maxDelayMs = 30000;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private pingTimeout: NodeJS.Timeout | null = null;
  private reconnectTimeout: NodeJS.Timeout | null = null;
  private isAlive = false;
  private healthState: PumpDevHealthState = PumpDevHealthState.ACTIVE;
  private lastDisconnectedTime = 0;

  constructor() {
    super();
  }

  public getHealthState(): PumpDevHealthState {
    return this.healthState;
  }

  public connect() {
    if (this.ws) {
      logger.warn('[PUMPDEV_CLIENT] Connection already exists, closing it first...');
      this.close();
    }

    const wsUrl = config.pumpDevWsUrl;
    logger.info(`[PUMPDEV_CLIENT] Connecting to PumpDev Socket.IO WS: ${wsUrl} (State: ${this.healthState})`);
    
    try {
      this.ws = new WebSocket(wsUrl);
      this.setupEventHandlers();
    } catch (error: any) {
      logger.error('[PUMPDEV_CLIENT] Failed to initiate connection:', error.message);
      this.handleConnectFailure();
    }
  }

  private handleConnectFailure() {
    this.errorCount++;
    HealthMonitor.recordResult('pumpdev', false);
    
    // Transition State Machine on failure
    if (this.healthState === PumpDevHealthState.ACTIVE) {
      this.healthState = PumpDevHealthState.OBSERVABILITY_ONLY;
    }
    
    if (this.lastDisconnectedTime === 0) {
      this.lastDisconnectedTime = Date.now();
    } else if (Date.now() - this.lastDisconnectedTime > 15 * 60 * 1000) {
      this.healthState = PumpDevHealthState.DISCONNECTED;
    }

    this.scheduleReconnect();
  }

  private setupEventHandlers() {
    if (!this.ws) return;

    this.ws.on('open', () => {
      logger.info('[PUMPDEV_CLIENT] Connection established successfully');
      this.reconnectAttempts = 0;
      this.errorCount = 0;
      this.healthState = PumpDevHealthState.ACTIVE;
      this.lastDisconnectedTime = 0;
      this.isAlive = true;
      HealthMonitor.recordResult('pumpdev', true);
      this.emit('connected');
    });

    this.ws.on('message', (data: WebSocket.Data) => {
      this.isAlive = true;
      MetricsCollector.incrementEvents();
      
      const rawMsg = data.toString();
      this.handleSocketIOMessage(rawMsg);
    });

    this.ws.on('error', (error) => {
      this.errorCount++;
      HealthMonitor.recordResult('pumpdev', false);

      const errorMsg = error.message || '';
      const is530 = errorMsg.includes('530') || errorMsg.includes('Unexpected server response: 530');
      if (is530) {
        logger.warn(`[PUMPDEV_CLIENT] Cloudflare 530 / Handshake issue encountered (State: ${this.healthState}). Soft logging.`);
      } else {
        logger.error('[PUMPDEV_CLIENT] Socket error:', error.message);
      }
      MetricsCollector.incrementError('PUMPDEV_WEBSOCKET');
    });

    this.ws.on('close', (code, reason) => {
      logger.warn(`[PUMPDEV_CLIENT] Connection closed. Code: ${code}, Reason: ${reason.toString()}`);
      this.emit('disconnected', code, reason);
      this.cleanup();
      
      // Transition state machine on close
      if (this.healthState === PumpDevHealthState.ACTIVE) {
        this.healthState = PumpDevHealthState.OBSERVABILITY_ONLY;
      }

      if (this.lastDisconnectedTime === 0) {
        this.lastDisconnectedTime = Date.now();
      } else if (Date.now() - this.lastDisconnectedTime > 15 * 60 * 1000) {
        this.healthState = PumpDevHealthState.DISCONNECTED;
      }

      this.scheduleReconnect();
    });
  }

  private handleSocketIOMessage(msg: string) {
    // Engine.IO + Socket.IO v4 message decoding
    if (msg.startsWith('0')) {
      // Handshake packet e.g. 0{"sid":"...","upgrades":[],"pingInterval":25000,"pingTimeout":5000}
      try {
        const handshake = JSON.parse(msg.substring(1));
        logger.info('[PUMPDEV_CLIENT] Socket.IO Handshake received:', handshake);
        
        // EIO=4 requires client to connect to namespace (send "40")
        this.sendRaw('40');
        
        const pingInterval = handshake.pingInterval || 25000;
        this.startHeartbeat(pingInterval);
      } catch (err: any) {
        logger.error('[PUMPDEV_CLIENT] Failed to parse handshake packet:', err.message);
      }
    } else if (msg.startsWith('2')) {
      // Ping from server
      this.sendRaw('3'); // Respond with Pong
    } else if (msg.startsWith('3')) {
      // Pong from server (if we sent ping)
      this.isAlive = true;
      if (this.pingTimeout) {
        clearTimeout(this.pingTimeout);
        this.pingTimeout = null;
      }
    } else if (msg.startsWith('42')) {
      // Message event e.g. 42["event_name", data]
      try {
        const parsed = JSON.parse(msg.substring(2));
        if (Array.isArray(parsed) && parsed.length >= 2) {
          const [eventName, eventData] = parsed;
          this.handleParsedEvent(eventName, eventData);
        }
      } catch (err: any) {
        logger.debug('[PUMPDEV_CLIENT] Error parsing event message:', err.message);
      }
    }
  }

  private handleParsedEvent(eventName: string, eventData: any) {
    if (!eventData || typeof eventData !== 'object') return;

    if (eventName === 'newCoinCreated' || eventName === 'newCoin' || eventName === 'create') {
      const rawEvent = {
        txType: 'create',
        mint: eventData.mint,
        name: eventData.name,
        symbol: eventData.symbol,
        traderPublicKey: eventData.creator || eventData.traderPublicKey || eventData.trader || eventData.userId
      };

      const normalized = EventNormalizer.normalize(rawEvent, 'pumpdev');
      if (normalized) {
        this.emit('NEW_TOKEN', normalized);
      }
    } else if (eventName === 'raydiumMigration' || eventName === 'migration' || eventName === 'migrate' || eventName === 'poolCreated') {
      const rawEvent = {
        txType: 'migrate',
        mint: eventData.mint,
        raydiumPool: eventData.raydiumPool || eventData.pool || eventData.targetPool
      };

      const normalized = EventNormalizer.normalize(rawEvent, 'pumpdev');
      if (normalized) {
        this.emit('MIGRATION', normalized);
      }
    }
  }

  private startHeartbeat(pingInterval: number) {
    this.cleanupHeartbeat();

    // In EIO=4, client pings server
    this.heartbeatInterval = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      if (!this.isAlive) {
        logger.warn('[PUMPDEV_CLIENT] No heartbeat response from server, terminating...');
        this.ws.terminate();
        return;
      }

      this.isAlive = false;
      this.sendRaw('2'); // Ping

      this.pingTimeout = setTimeout(() => {
        if (!this.isAlive) {
          logger.warn('[PUMPDEV_CLIENT] Heartbeat ping timed out, terminating...');
          this.ws?.terminate();
        }
      }, 10000);
    }, pingInterval);
  }

  private cleanupHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.pingTimeout) {
      clearTimeout(this.pingTimeout);
      this.pingTimeout = null;
    }
  }

  private scheduleReconnect() {
    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), this.maxDelayMs);
    
    // Scale reconnection delay up to 5 minutes (300000ms) if in PASSIVE_SYNC or DISCONNECTED
    let finalDelay = delay;
    if (this.healthState === PumpDevHealthState.OBSERVABILITY_ONLY || this.healthState === PumpDevHealthState.DISCONNECTED) {
      finalDelay = Math.max(delay, 300000);
    }

    logger.info(`[PUMPDEV_CLIENT] Scheduling reconnection in ${finalDelay / 1000}s (Attempt #${this.reconnectAttempts}, State: ${this.healthState})`);

    // BUG-3 FIX: Store timeout ID so close()/cleanup() can cancel it
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      this.connect();
    }, finalDelay);
  }

  private sendRaw(data: string) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(data);
    }
  }

  private cleanup() {
    this.cleanupHeartbeat();
    // BUG-3 FIX: Cancel pending reconnect timeout to prevent ghost connections
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.isAlive = false;
  }

  public subscribeToken(mint: string) {
    // No-op - we only listen to global public events on PumpDev
  }

  public unsubscribeToken(mint: string) {
    // No-op
  }

  public subscribeAccount(wallet: string) {
    // No-op
  }

  public unsubscribeAccount(wallet: string) {
    // no-op
  }

  public disconnect() {
    this.close();
  }

  public close() {
    this.cleanup();
    this.removeAllListeners();
    if (this.ws) {
      this.ws.removeAllListeners();
      try {
        this.ws.close();
      } catch (err) {
        // ignore
      }
      this.ws = null;
    }
  }
}
