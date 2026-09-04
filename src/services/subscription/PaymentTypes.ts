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

export type SubscriptionTier = 'PRO' | 'ELITE';

export interface SubscriptionPlanInfo {
  tier: SubscriptionTier;
  name: string;
  priceUsd: number;
  durationDays: number;
  description: string;
  perks: string[];
}

export const SUBSCRIPTION_PLANS: Record<SubscriptionTier, SubscriptionPlanInfo> = {
  PRO: {
    tier: 'PRO',
    name: 'PRO TRADER',
    priceUsd: config.subscriptionPriceProUsd || 99,
    durationDays: config.subscriptionDurationDays || 7,
    description: 'Moon Tokens, Smart Money, 700+ Wallets & Real-Time Alerts',
    perks: [
      '🚀 MOON TOKEN & 💎 FOMO SMART MONEY Alphas',
      '🧠 Verified Solo SMART MONEY signals',
      '700+ Curated Smart Money Wallets',
      'In-Place Telegram Alert Upgrades',
      '20% Recurring Referral Commission ($20/wk)',
    ],
  },
  ELITE: {
    tier: 'ELITE',
    name: 'ELITE SYNDICATE',
    priceUsd: config.subscriptionPriceEliteUsd || 500,
    durationDays: config.subscriptionDurationDays || 7,
    description: 'Exclusive Super Moons, Dedicated Pipeline & Telemetry Ledger',
    perks: [
      '🔥 Exclusive Priority SUPER MOON Alerts',
      '⭐ All 6 Canonical Signal Classes Included',
      'Dedicated Sub-Second Ingestion Stream',
      'Historical Signal Telemetry Ledger & Raw Exports',
      '20% Recurring Referral Commission ($100/wk)',
      '5 Active Referrals = Free VIP Pass',
    ],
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
  tier?: SubscriptionTier;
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
  tier?: SubscriptionTier;
}
