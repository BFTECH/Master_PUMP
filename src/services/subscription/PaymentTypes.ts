import { config } from '../../shared/config';

export interface PaymentMethodConfig {
  id: string;
  name: string;
  symbol: string;
  network: 'Solana';
  tokenMint: string; // 'native' for SOL or SPL mint address (e.g. USDC)
  treasuryWallet: string;
  enabled: boolean;
  priceMode: 'fixed_usd' | 'usd_reference';
  decimals: number;
}

export const SUPPORTED_PAYMENT_METHODS: Record<string, PaymentMethodConfig> = {
  USDC: {
    id: 'USDC',
    name: 'USD Coin',
    symbol: 'USDC',
    network: 'Solana',
    tokenMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC Mainnet SPL Token Mint
    treasuryWallet: config.subscriptionTreasuryWallet,
    enabled: true,
    priceMode: 'fixed_usd',
    decimals: 6,
  },
  SOL: {
    id: 'SOL',
    name: 'Solana',
    symbol: 'SOL',
    network: 'Solana',
    tokenMint: 'native',
    treasuryWallet: config.subscriptionTreasuryWallet,
    enabled: true,
    priceMode: 'usd_reference',
    decimals: 9,
  },
};

export interface PaymentQuote {
  methodId: string;
  symbol: string;
  network: string;
  requiredAmount: number;
  requiredAmountFormatted: string;
  minAcceptedAmount: number;
  priceUsd: number;
  targetPriceUsd: number;
  treasuryWallet: string;
  tokenMint: string;
  quotedAt: number;
  expiresAt: number;
  solanaPayUrl?: string;
  phantomDeepLink?: string;
}

export interface PaymentVerificationResult {
  valid: boolean;
  txSignature: string;
  methodId?: string;
  symbol?: string;
  amountTransferred?: number;
  amountUsd?: number;
  payerAddress?: string;
  treasuryWallet?: string;
  errorMessage?: string;
}
