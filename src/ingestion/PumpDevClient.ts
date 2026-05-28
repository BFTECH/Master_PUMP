import { EventEmitter } from 'events';
import { logger } from '../shared/logger';

export class PumpDevClient extends EventEmitter {
  constructor() {
    super();
  }

  public connect() {
    logger.info('[PUMPDEV_CLIENT] Stub connector: No API key configured. Standing by...');
  }

  public subscribeToken(mint: string) {
    // no-op stub
  }

  public unsubscribeToken(mint: string) {
    // no-op stub
  }

  public subscribeAccount(wallet: string) {
    // no-op stub
  }

  public unsubscribeAccount(wallet: string) {
    // no-op stub
  }

  public disconnect() {
    // no-op stub
  }
}
