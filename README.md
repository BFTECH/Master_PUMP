# Master PUMP — Quantitative Trading & ML Engine (V3.1)

Master PUMP is a professional quantitative trading framework designed to detect statistically high-expectancy investment opportunities in Solana tokens newly created on pump.fun. 

The system prioritizes maximizing **Profit Factor** and **Expectancy** net of slippage and transaction costs over standard ML classification metrics (such as Accuracy or F1).

---

## 1. Modular Architecture (V3.1)

The codebase is split into an offline Python training loop and a zero-dependency TypeScript real-time ingestion & execution loop:

```
[ Solana WS Streams ] ──> Ingestor (index.ts) ──> Event Lake (ImmutableEvent.ts)
                                                      │
                                                      ▼ (Real-time Snapshots)
Positions ◄── Execution (ExecutionEngine.ts) ◄── Sizing ◄── ML Inference (ONNXInferenceEngine.ts)
```

---

## 2. Directory Layout & Key Components

```
/root/workspace/master_pump
├── scratch/
│   └── train_v3_1_ensemble.py        # Python: ML stacking ensemble (LGBM, CatBoost, XGBoost) & Meta-Labeler
├── src/
│   ├── ingestion/
│   │   ├── index.ts                  # Raw WS events ingestion & command routing
│   │   ├── PumpPortalClient.ts       # WebSocket client with subscription management (limit 200 tokens)
│   │   └── EventLakeCollector.ts     # Data Lake writer storing raw creations/trades
│   ├── models/
│   │   ├── ImmutableEvent.ts         # Schema for raw Solana WebSocket events
│   │   ├── Alert.ts                  # Alert documents (contains scoreSnapshot and dynamic Kelly positionSize)
│   │   ├── Token.ts                  # Metadata of evaluated pump.fun tokens
│   │   ├── Trade.ts                  # Trades database (populated in real-time)
│   │   └── DecisionTrace.ts          # Snapshots of features, gates, and decisions for validation feedback
│   ├── engines/
│   │   ├── alpha/
│   │   │   ├── AlphaScoreEngine.ts   # Core ML pipeline manager (Ingest -> Features -> Inference -> Kelly -> Alert)
│   │   │   ├── ONNXInferenceEngine.ts # Zero-dependency pure-TS LightGBM JSON tree evaluator
│   │   │   ├── TimeSeriesFeatureExtractor.ts # Reconstructs 13 snapshots (t0-t180s) to calculate slopes/curvatures
│   │   │   ├── OrderFlowImbalanceAnalyzer.ts # Time-decayed Exponential OFI calculator
│   │   │   ├── ExecutionEngine.ts    # Open/updates positions using dynamic positionSize
│   │   │   └── models/               # Directory storing JSON-serialized tree weights
│   │   │       ├── model_a_survival.json
│   │   │       ├── model_b_roi_q50.json
│   │   │       ├── model_b_roi_q10.json
│   │   │       ├── model_b_roi_q90.json
│   │   │       └── model_c_meta.json
│   └── workers/
│       └── AnalyticsCron.ts          # Daily reporting cron measuring drift, calibration, and corrected Profit Factor
```

---

## 3. Core Engine Pipeline Flow (180-second Window)

When a token is launched, the following real-time sequence is executed:

1.  **Creation Ingestion:** [EventLakeCollector.ts](file:///root/workspace/master_pump/src/ingestion/EventLakeCollector.ts) writes a `NEW_TOKEN` record to MongoDB.
2.  **WS Trade Subscriptions:** The ingestion service subscribes to the token's trades on the WebSocket stream, writing all raw executions to the `TRADE` collection in the Event Lake.
3.  **180s Evaluation:** Once the token reaches an age of 180 seconds, [AlphaScoreEngine.ts](file:///root/workspace/master_pump/src/engines/alpha/AlphaScoreEngine.ts) loads the trades.
4.  **Time Series Feature Extraction:** [TimeSeriesFeatureExtractor.ts](file:///root/workspace/master_pump/src/engines/alpha/TimeSeriesFeatureExtractor.ts) generates 13 snapshots (spaced every 15s from $t_0$ to $t_{180}$). It extracts OFI slopes, MC curvature, holder entropy decay, and smart money ratios.
5.  **Multi-Model Inference:** [ONNXInferenceEngine.ts](file:///root/workspace/master_pump/src/engines/alpha/ONNXInferenceEngine.ts) runs native evaluations:
    *   **Model A (P-Survival):** Classifier predicting the probability that the token does not rug in 1 hour.
    *   **Model B (Expected ROI & Bounds):** Quantile Regressors predicting Expected Log-ROI and its 10th and 90th percentile bounds (uncertainty interval).
    *   **Model C (Meta-Labeler):** Classifier trained via out-of-sample stacking to decide if execution conditions are favorable.
6.  **Position Sizing:** We estimate expected value (EV) and raw Kelly size. We scale Kelly by the Meta-Labeler's confidence, liquidity, and the inverse prediction uncertainty.
7.  **Order Execution:** If `Model C` recommends execution and $EV > 4\%$, a buy trade is dispatched with the dynamic position size.

---

## 4. How to Train & Retrain Models

1.  **Preparation:** Ensure your MongoDB instance contains resolved tokens (tokens older than 24 hours).
2.  **Execution:** Run the offline pipeline script:
    ```bash
    python3 scratch/train_v3_1_ensemble.py
    ```
3.  **Result:** The script will fetch events, reconstruct the series temporal matrices, fit the LightGBM models, and output the updated tree structures directly to `src/engines/alpha/models/`.
4.  **Zero-downtime Deployment:** The NodeJS inference engine automatically picks up the updated JSON trees during initialization without requiring restarts or binary rebuilds.

---

## 5. Deploy & Operations (Production)

> ⚠️ **Una sola carpeta = fuente de verdad.** `/root/workspace/master_pump` es a la vez el repo git y la carpeta de producción. `/var/www/master_pump` es solo un symlink hacia ella (`/var/www/master_pump -> /root/workspace/master_pump`). **Nunca edites `/var/www` directamente** — resolvió al repo y editar ahí es editar el repo, pero sin pasarte por git.

### Flujo de deploy estándar (build → restart → commit)

```bash
cd /root/workspace/master_pump

# 1. Compilar (src/ → dist/)
npx tsc

# 2. Reiniciar los procesos afectados (recargan el dist/ recién compilado)
pm2 restart pulse-bot          # bot de Telegram
pm2 restart pulse-fomo         # monitor FOMO
pm2 restart pulse-ingestion    # ingesta de eventos
pm2 restart pulse-workers      # cola de trabajos
pm2 restart pulse-crons        # crons

# 3. Versionar el código (NUNCA dist/, .env ni scratch/)
git add -A
git commit -m "fix(...): descripción del cambio"
git push origin main           # → github.com/BFTECH/Master_PUMP
```

### Procesos PM2 (referencia)

| Proceso | Entry point | Qué hace |
|---|---|---|
| `fomo-resolver-api` | `standalone_fomo_api.js` | Resolver de identidades FOMO (sirve el puerto **3005**; está FUERA de `ecosystem.config.js`) |
| `pulse-fomo` | `dist/engines/fomo/index.js` | Monitor de wallets FOMO |
| `pulse-bot` | `dist/bot/pulseBot.js` | Bot de Telegram |
| `pulse-ingestion` | `dist/ingestion/index.js` | Ingesta de eventos |
| `pulse-workers` | `dist/queue/index.js` | Cola de trabajos |
| `pulse-crons` | `dist/crons/index.js` | Tareas programadas |

### Reglas de oro (para no desincronizar)

| Regla | Por qué |
|---|---|
| `dist/` está gitignored | Es build output; se regenera con `npx tsc`. Nunca lo commitees. |
| `.env` está gitignored | Contiene secretos (MONGO_URI, tokens, RPCs). Vive solo en disco. |
| `scratch/`, `*.txt`, `check_*.js`, `find_*.js`, `query_db.js` están gitignored | Scripts de exploración/auditoría, no son código del proyecto. |
| Para cambiar `node_args` o `max_memory_restart` usa `pm2 delete` + `pm2 start ecosystem.config.js --only <app>` | `pm2 restart` NO re-lee `node_args` del ecosystem file. |
| El resolver API se reinicia aparte: `pm2 restart fomo-resolver-api` | No está declarado en `ecosystem.config.js`. |

### Verificación rápida post-deploy

```bash
pm2 list                          # todos online, 0 restarts recientes
pm2 logs pulse-fomo --lines 20     # sin errores de arranque
curl -s http://localhost:3005/health   # resolver API OK
```
