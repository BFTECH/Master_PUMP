import { FomoConvergenceIntelligence } from '../../engines/fomo/FomoConvergenceIntelligence';
import { ConvergenceBufferItem, BuyerInfo } from '../../engines/smartMoney/ConvergenceDetector';

describe('FomoConvergenceIntelligence Invariants', () => {
  const createBuyer = (id: string, opts: Partial<BuyerInfo>): BuyerInfo => ({
    wallet: `WALLET_${id}`,
    handle: `Trader_${id}`,
    tiers: [],
    timestamp: new Date(),
    solSpent: 10,
    marketCap: 50000,
    dataQuality: 'PROFILED',
    ...opts
  });

  const createConvergence = (buyers: BuyerInfo[], elapsedMs: number = 60000): ConvergenceBufferItem => {
    const uniqueBuyers = new Map<string, BuyerInfo>();
    buyers.forEach(b => uniqueBuyers.set(b.wallet, b));
    return {
      mint: 'MOCK_MINT',
      firstBuyAt: Date.now() - elapsedMs,
      lastBuyAt: Date.now(),
      marketCapAtTrigger: 50000,
      uniqueBuyers,
      signaled: false
    };
  };

  it('TEST 1: 3 Elite > 3 Rookie', () => {
    const elites = [
      createBuyer('A', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' }),
      createBuyer('B', { qualityScore: 92, walletConfidence: 0.85, smartWalletReputation: 'ELITE' }),
      createBuyer('C', { qualityScore: 90, walletConfidence: 0.8, smartWalletReputation: 'TRUSTED' })
    ];
    
    const rookies = [
      createBuyer('D', { qualityScore: 40, walletConfidence: 0.6, smartWalletReputation: 'UNKNOWN' }),
      createBuyer('E', { qualityScore: 35, walletConfidence: 0.5, smartWalletReputation: 'UNKNOWN' }),
      createBuyer('F', { qualityScore: 30, walletConfidence: 0.4, smartWalletReputation: 'UNKNOWN' })
    ];

    const scoreElite = FomoConvergenceIntelligence.calculateConviction(createConvergence(elites, 60000));
    const scoreRookie = FomoConvergenceIntelligence.calculateConviction(createConvergence(rookies, 60000));

    expect(scoreElite).toBeGreaterThan(scoreRookie);
  });

  it('TEST 2: 3 Elite in 10s > 3 Elite in 4min', () => {
    const elites = [
      createBuyer('A', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' }),
      createBuyer('B', { qualityScore: 92, walletConfidence: 0.85, smartWalletReputation: 'ELITE' }),
      createBuyer('C', { qualityScore: 90, walletConfidence: 0.8, smartWalletReputation: 'ELITE' })
    ];

    const scoreFast = FomoConvergenceIntelligence.calculateConviction(createConvergence(elites, 10000));
    const scoreSlow = FomoConvergenceIntelligence.calculateConviction(createConvergence(elites, 240000));

    expect(scoreFast).toBeGreaterThan(scoreSlow);
  });

  it('TEST 3: 5 Elite > 1 Elite', () => {
    const elite1 = createBuyer('A', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' });
    const elite2 = createBuyer('B', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' });
    const elite3 = createBuyer('C', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' });
    const elite4 = createBuyer('D', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' });
    const elite5 = createBuyer('E', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' });

    const scoreMany = FomoConvergenceIntelligence.calculateConviction(createConvergence([elite1, elite2, elite3, elite4, elite5], 60000));
    const scoreOne = FomoConvergenceIntelligence.calculateConviction(createConvergence([elite1], 60000));

    expect(scoreMany).toBeGreaterThan(scoreOne);
  });

  it('TEST 4: 3 Elite + 2 Unprofiled preserves high quality', () => {
    const elites = [
      createBuyer('A', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' }),
      createBuyer('B', { qualityScore: 92, walletConfidence: 0.85, smartWalletReputation: 'ELITE' }),
      createBuyer('C', { qualityScore: 90, walletConfidence: 0.8, smartWalletReputation: 'TRUSTED' })
    ];
    
    const unprofiled = [
      createBuyer('X', { dataQuality: 'UNPROFILED', qualityScore: undefined, smartWalletReputation: 'UNKNOWN' }),
      createBuyer('Y', { dataQuality: 'UNPROFILED', qualityScore: undefined, smartWalletReputation: 'UNKNOWN' })
    ];

    const scoreElitesOnly = FomoConvergenceIntelligence.calculateConviction(createConvergence(elites, 60000));
    const scoreMixed = FomoConvergenceIntelligence.calculateConviction(createConvergence([...elites, ...unprofiled], 60000));

    // Adding unprofiled should increase buyer strength, potentially boosting the score, but definitely not tank it.
    expect(scoreMixed).toBeGreaterThanOrEqual(scoreElitesOnly);
  });

  it('TEST 5: 5 Unprofiled produces convergence but not fake high quality', () => {
    const unprofiled = [
      createBuyer('U1', { dataQuality: 'UNPROFILED', qualityScore: undefined }),
      createBuyer('U2', { dataQuality: 'UNPROFILED', qualityScore: undefined }),
      createBuyer('U3', { dataQuality: 'UNPROFILED', qualityScore: undefined }),
      createBuyer('U4', { dataQuality: 'UNPROFILED', qualityScore: undefined }),
      createBuyer('U5', { dataQuality: 'UNPROFILED', qualityScore: undefined })
    ];

    const score = FomoConvergenceIntelligence.calculateConviction(createConvergence(unprofiled, 60000));
    
    // With WQ=50 (default), buyerStrength=~0.86, temporal=~0.71
    // Base = 0.6*0.5 + 0.25*0.86 + 0.15*0.71 = 0.3 + 0.215 + 0.1065 = 0.6215 -> ~62 score
    expect(score).toBeGreaterThan(40);
    expect(score).toBeLessThan(75);
  });

  it('TEST 6: 1 Elite < 3 Elite', () => {
    const elite1 = createBuyer('A', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' });
    const elite2 = createBuyer('B', { qualityScore: 92, walletConfidence: 0.85, smartWalletReputation: 'ELITE' });
    const elite3 = createBuyer('C', { qualityScore: 90, walletConfidence: 0.8, smartWalletReputation: 'ELITE' });

    const scoreOne = FomoConvergenceIntelligence.calculateConviction(createConvergence([elite1], 60000));
    const scoreThree = FomoConvergenceIntelligence.calculateConviction(createConvergence([elite1, elite2, elite3], 60000));

    expect(scoreOne).toBeLessThan(scoreThree);
  });

  it('TEST 7: 3 Rookie + very fast < 3 Elite + slower', () => {
    const elites = [
      createBuyer('A', { qualityScore: 95, walletConfidence: 0.9, smartWalletReputation: 'ELITE' }),
      createBuyer('B', { qualityScore: 92, walletConfidence: 0.85, smartWalletReputation: 'ELITE' }),
      createBuyer('C', { qualityScore: 90, walletConfidence: 0.8, smartWalletReputation: 'ELITE' })
    ];
    
    const rookies = [
      createBuyer('D', { qualityScore: 40, walletConfidence: 0.6 }),
      createBuyer('E', { qualityScore: 35, walletConfidence: 0.5 }),
      createBuyer('F', { qualityScore: 30, walletConfidence: 0.4 })
    ];

    const scoreRookieFast = FomoConvergenceIntelligence.calculateConviction(createConvergence(rookies, 10000)); // 10s
    const scoreEliteSlow = FomoConvergenceIntelligence.calculateConviction(createConvergence(elites, 180000)); // 3min

    expect(scoreRookieFast).toBeLessThan(scoreEliteSlow);
  });
});
