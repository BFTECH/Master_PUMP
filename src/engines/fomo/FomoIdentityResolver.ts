export interface ResolutionResult {
  handle: string;
  wallet: string | null;
  status: 'resolved' | 'unresolved';
  source: 'FOMO_WEB' | 'FOMO_IDENTITY_CACHE' | 'FOMOSCAN_API' | 'MANUAL';
  confidence: 'VERIFIED' | 'HIGH' | 'LOW';
  reason?: string;
  metadata?: Record<string, any>;
}

export interface FomoIdentityResolverProvider {
  name: string;
  resolve(handle: string): Promise<ResolutionResult>;
}
