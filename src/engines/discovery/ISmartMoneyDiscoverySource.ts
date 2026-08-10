export interface CandidateWallet {
    address: string;
    source: 'FOMO' | 'ONCHAIN' | 'BOTH';
    fomoHandle?: string;
    discoveredAt: Date;
}

export interface ISmartMoneyDiscoverySource {
    start(): void;
    stop(): void;
}
