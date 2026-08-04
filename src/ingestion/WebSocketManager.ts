import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { logger } from '../shared/logger';
import { MetricsCollector } from '../shared/metrics';

export class WebSocketManager extends EventEmitter {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private maxDelayMs = 30000;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private pingTimeout: NodeJS.Timeout | null = null;
  private reconnectTimeout: NodeJS.Timeout | null = null;
  private isAlive = false;

  constructor(private url: string) {
    super();
  }

  public connect() {
    if (this.ws) {
      logger.warn('[WS_MANAGER] Connection already exists, closing it first...');
      this.close();
    }

    logger.info(`[WS_MANAGER] Connecting to WS: ${this.url}`);
    
    try {
      this.ws = new WebSocket(this.url);
      this.setupEventHandlers();
    } catch (error: any) {
      logger.error('[WS_MANAGER] Failed to initiate connection:', error.message);
      this.scheduleReconnect();
    }
  }

  private setupEventHandlers() {
    if (!this.ws) return;

    this.ws.on('open', () => {
      logger.info('[WS_MANAGER] Connection established successfully');
      this.reconnectAttempts = 0;
      this.isAlive = true;
      this.emit('connected');
      this.startHeartbeat();
    });

    this.ws.on('message', (data: WebSocket.Data) => {
      this.isAlive = true;
      MetricsCollector.incrementEvents();
      try {
        const messageStr = data.toString();
        const parsed = JSON.parse(messageStr);
        this.emit('message', parsed);
      } catch (error: any) {
        logger.debug('[WS_MANAGER] Received raw non-JSON message or parse error:', error.message);
        this.emit('raw_message', data);
      }
    });

    this.ws.on('error', (error) => {
      logger.error('[WS_MANAGER] Socket error:', error.message);
      MetricsCollector.incrementError('WEBSOCKET');
      this.emit('error', error);
    });

    this.ws.on('close', (code, reason) => {
      logger.warn(`[WS_MANAGER] Connection closed. Code: ${code}, Reason: ${reason.toString()}`);
      this.emit('disconnected', code, reason);
      this.cleanup();
      
      // If 530 (Unauthorized/Invalid Key) or similar, maybe slow down or notify
      if (code === 1008 || (reason && reason.toString().includes('530'))) {
        logger.error('[WS_MANAGER] Critical authentication error (530). Increasing backoff...');
        this.maxDelayMs = 60000; 
      }
      
      this.scheduleReconnect();
    });

    // Handle ping/pong if native on WS
    this.ws.on('ping', () => {
      this.isAlive = true;
      this.ws?.pong();
    });

    this.ws.on('pong', () => {
      this.isAlive = true;
      if (this.pingTimeout) clearTimeout(this.pingTimeout);
    });
  }

  private startHeartbeat() {
    this.cleanupHeartbeat();

    this.heartbeatInterval = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      if (!this.isAlive) {
        logger.warn('[WS_MANAGER] No heartbeat response (pong) within interval, terminating connection...');
        this.ws.terminate();
        return;
      }

      this.isAlive = false;
      this.ws.ping();
      
      // If we don't get a pong within 10 seconds, mark as dead
      this.pingTimeout = setTimeout(() => {
        if (!this.isAlive) {
          logger.warn('[WS_MANAGER] Heartbeat ping timed out, terminating...');
          this.ws?.terminate();
        }
      }, 10000);

    }, 30000); // Check every 30 seconds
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
    // Exponential backoff: 1s -> 2s -> 4s -> 8s -> 16s -> 30s max
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), this.maxDelayMs);
    logger.info(`[WS_MANAGER] Scheduling reconnection in ${delay / 1000}s (Attempt #${this.reconnectAttempts})`);

    // BUG-3 FIX: Store timeout ID so close()/cleanup() can cancel it
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      this.connect();
    }, delay);
  }

  public send(payload: any) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const data = JSON.stringify(payload);
      this.ws.send(data);
    } else {
      logger.warn('[WS_MANAGER] Cannot send payload, connection is not open');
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

  public close() {
    this.cleanup();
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
