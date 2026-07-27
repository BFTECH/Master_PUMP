import { QueueManager } from './QueueManager';

// Define names
export const QUEUE_NAMES = {
  NEW_TOKENS: 'pulse-new-tokens',
  TOKEN_TRADES: 'pulse-token-trades',
  ACCOUNT_TRADES: 'pulse-account-trades',
  RISK_ANALYSIS: 'pulse-risk-analysis',
  ALPHA_SCORING: 'pulse-alpha-scoring',
  ALERTS: 'pulse-alerts',
  WALLET_PROFILE_UPDATE: 'pulse-wallet-profile-update',
  MOMENTUM_SCORING: 'pulse-momentum-scoring',
};

// Export Queues
export const newTokensQueue = QueueManager.getQueue(QUEUE_NAMES.NEW_TOKENS);
export const tokenTradesQueue = QueueManager.getQueue(QUEUE_NAMES.TOKEN_TRADES);
export const accountTradesQueue = QueueManager.getQueue(QUEUE_NAMES.ACCOUNT_TRADES);
export const riskAnalysisQueue = QueueManager.getQueue(QUEUE_NAMES.RISK_ANALYSIS);
export const alphaScoringQueue = QueueManager.getQueue(QUEUE_NAMES.ALPHA_SCORING);
export const alertsQueue = QueueManager.getQueue(QUEUE_NAMES.ALERTS);
export const walletProfileUpdateQueue = QueueManager.getQueue(QUEUE_NAMES.WALLET_PROFILE_UPDATE);
export const momentumScoringQueue = QueueManager.getQueue(QUEUE_NAMES.MOMENTUM_SCORING);
