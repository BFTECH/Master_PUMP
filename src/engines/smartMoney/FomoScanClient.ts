import axios, { AxiosInstance } from 'axios';
import { logger } from '../../shared/logger';
import { config } from '../../shared/config';

export interface FomoIdentity {
  handle: string;
  displayName: string | null;
  avatar: string | null;
  followers: number;
  following: number;
  wallets: {
    solana: string | null;
    evm: string | null;
  };
}

export interface FomoResolveResult {
  input: any;
  kind: string;
  status: 'observed' | 'not_observed';
  identity?: FomoIdentity;
}

class FomoScanClientService {
  private client: AxiosInstance | null = null;
  private isConfigured = false;
  private rateLimitUntil: number = 0; // Timestamp when rate limit expires
  private quotaExceeded = false; // Flag to stop requests if quota is gone

  constructor() {
    const apiKey = config.fomoScanApiKey || process.env.FOMOSCAN_API_KEY;
    if (apiKey) {
      this.client = axios.create({
        baseURL: 'https://api.fomoscan.sh',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000,
      });
      this.isConfigured = true;
      logger.info('[FOMOSCAN] FomoScanClient initialized with API Key.');
    } else {
      logger.warn('[FOMOSCAN] No FOMOSCAN_API_KEY found. FomoScanClient will silently ignore requests.');
    }
  }

  private isAvailable(): boolean {
    if (!this.isConfigured || !this.client) return false;
    if (this.quotaExceeded) return false;
    if (Date.now() < this.rateLimitUntil) return false;
    return true;
  }

  private handleApiError(err: any, context: string) {
    if (err.response) {
      const status = err.response.status;
      const errorCode = err.response.data?.error?.code;
      const retryAfter = err.response.data?.error?.retryAfter;

      if (status === 429 || errorCode === 'RATE_LIMITED') {
        const delaySeconds = retryAfter || 60;
        this.rateLimitUntil = Date.now() + (delaySeconds * 1000);
        logger.warn(`[FOMOSCAN] ${context} Rate limited. Backing off for ${delaySeconds}s.`);
      } else if (errorCode === 'QUOTA_EXCEEDED') {
        this.quotaExceeded = true;
        logger.error(`[FOMOSCAN] ${context} QUOTA EXCEEDED. Disabling FomoScanClient for this session.`);
      } else {
        logger.error(`[FOMOSCAN] ${context} Error ${status}: ${errorCode || err.message}`);
      }
    } else {
      logger.error(`[FOMOSCAN] ${context} Network/Timeout error: ${err.message}`);
    }
  }

  /**
   * Fetches the FOMO identity for a single wallet.
   * Returns null if not found (404 NOT_OBSERVED) or if the API is disabled/rate-limited.
   */
  public async getIdentityByWallet(address: string, chain: 'solana' | 'evm' = 'solana'): Promise<{ identity: FomoIdentity, asOf: string } | null> {
    if (!this.isAvailable()) return null;

    try {
      const response = await this.client!.get(`/v1/identities/by-wallet/${chain}/${address}`);
      
      // Response format: { data: { identities: [...] }, meta: { asOf } }
      const identities = response.data?.data?.identities;
      if (identities && identities.length > 0) {
        return {
          identity: identities[0],
          asOf: response.data?.meta?.asOf
        };
      }
      return null;
    } catch (err: any) {
      if (err.response && err.response.status === 404) {
        // NOT_OBSERVED - perfectly normal
        return null;
      }
      this.handleApiError(err, 'getIdentityByWallet');
      return null;
    }
  }

  /**
   * Batch resolves up to 100 wallets/handles in a single request.
   */
  public async resolveBatch(items: Array<{ chain: 'solana' | 'evm', address: string } | { handle: string } | { twitter: string }>): Promise<FomoResolveResult[]> {
    if (!this.isAvailable()) return [];
    if (items.length === 0) return [];
    if (items.length > 100) {
      logger.warn(`[FOMOSCAN] Batch size ${items.length} exceeds 100. Truncating.`);
      items = items.slice(0, 100);
    }

    try {
      const response = await this.client!.post(`/v1/resolve`, { items });
      return response.data?.data?.results || [];
    } catch (err: any) {
      this.handleApiError(err, 'resolveBatch');
      return [];
    }
  }
}

export const FomoScanClient = new FomoScanClientService();
