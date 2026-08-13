import { logger } from '../../shared/logger';
import FomoTradeEvent, { IFomoTradeEvent } from '../../models/FomoTradeEvent';
import IdentityCorrelation, { IIdentityCorrelation, ICorrelationCandidate } from '../../models/IdentityCorrelation';
import { SolanaTradeAttributionEngine, AttributionResult } from './SolanaTradeAttributionEngine';

export class FomoIdentityCorrelationEngine {
    private attributionEngine: SolanaTradeAttributionEngine;

    constructor() {
        this.attributionEngine = new SolanaTradeAttributionEngine();
    }

    /**
     * Procesa un nuevo FomoTradeEvent
     */
    public async processNewEvent(eventId: string) {
        try {
            const event = await FomoTradeEvent.findById(eventId);
            if (!event || event.processed) return;

            logger.info(`[CorrelationEngine] Procesando evento de trade para ${event.fomoHandle}`);

            // 1. Obtener o crear el IdentityCorrelation
            let identity = await IdentityCorrelation.findOne({ fomoHandle: event.fomoHandle });
            if (!identity) {
                identity = new IdentityCorrelation({
                    fomoHandle: event.fomoHandle,
                    status: 'UNKNOWN',
                    candidates: []
                });
            }

            if (identity.status === 'VERIFIED') {
                // Ya tenemos la wallet, solo podríamos auditar si sigue matcheando
                event.processed = true;
                await event.save();
                return;
            }

            // 2. Buscar en blockchain (discovery + attribution)
            const matchedAttributions = await this.attributionEngine.findCandidates(event);

            if (matchedAttributions.length === 0) {
                event.correlationStatus = 'NO_CANDIDATES';
                event.processed = true;
                await event.save();
                return;
            }

            // 3. Evaluar y actualizar vectores de evidencia
            for (const attr of matchedAttributions) {
                await this.updateCandidate(identity, event, attr);
            }

            // 4. Recalcular Status Global (Thresholds)
            this.recalculateIdentityStatus(identity);

            await identity.save();
            
            event.correlationStatus = 'CANDIDATE_FOUND';
            event.processed = true;
            await event.save();

        } catch (error) {
            logger.error(`[CorrelationEngine] Error procesando evento ${eventId}: ${error}`);
        }
    }

    private async updateCandidate(identity: IIdentityCorrelation, event: IFomoTradeEvent, attr: AttributionResult) {
        // Encontrar si el candidato ya existe
        let candidate = identity.candidates.find(c => c.wallet === attr.wallet);
        if (!candidate) {
            candidate = {
                wallet: attr.wallet,
                matchedTradeEvents: [],
                evidences: [],
                aggregateConfidence: 0,
                firstMatchAt: new Date(),
                lastMatchAt: new Date()
            } as any;
            identity.candidates.push(candidate!);
        }

        if (!candidate!.matchedTradeEvents.includes(event._id.toString())) {
            candidate!.matchedTradeEvents.push(event._id.toString());
            
            // Vector de evidencia (altamente determinista gracias a exact amounts)
            const evidence = {
                tokenMatch: true,
                timeProximity: 0, // Se calcularía con tx.blockTime
                solAmountMatch: attr.matchedInAmount || attr.matchedOutAmount,
                tokenAmountMatch: attr.matchedInAmount || attr.matchedOutAmount,
                poolMatch: true, // Si provider hace match con programId
                transactionStructureValid: true,
                signerMatch: true,
                confidenceScore: 1.0 // Si coinciden montos exactos, confidence = 1.0
            };
            
            candidate!.evidences.push(evidence);
            candidate!.lastMatchAt = new Date();
            
            // Recalcular agregado (por ejemplo, promedio de confidences o acumulativo)
            candidate!.aggregateConfidence = candidate!.evidences.reduce((acc, ev) => acc + ev.confidenceScore, 0) / candidate!.evidences.length;
        }
    }

    private recalculateIdentityStatus(identity: IIdentityCorrelation) {
        // Reglas estrictas:
        // - Necesitamos al menos 3 eventos con confidence alto
        // - No debe haber más de un candidato superando el threshold (conflicto)
        
        let verifiedCandidates = 0;
        let topCandidateWallet: string | null = null;

        for (const candidate of identity.candidates) {
            if (candidate.matchedTradeEvents.length >= 3 && candidate.aggregateConfidence > 0.9) {
                verifiedCandidates++;
                topCandidateWallet = candidate.wallet;
            }
        }

        if (verifiedCandidates > 1) {
            identity.status = 'CONFLICT';
        } else if (verifiedCandidates === 1) {
            identity.status = 'VERIFIED';
            identity.verifiedWallet = topCandidateWallet;
            logger.info(`[CorrelationEngine] 🎯 IDENTIDAD VERIFICADA: ${identity.fomoHandle} -> ${topCandidateWallet}`);
        } else if (identity.candidates.length > 0) {
            identity.status = 'CANDIDATE';
        } else {
            identity.status = 'UNKNOWN';
        }
    }
}
