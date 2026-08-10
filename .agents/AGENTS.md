# Rules & Architectural Guidelines for AI Coding Agents

Welcome to Master PUMP! As a pair-programming AI agent, you must strictly follow these instructions and rules when working on this codebase.

---

## ⚠️ 3 REGLAS GLOBALES INQUEBRANTABLES (LEER ANTES DE EMPEZAR)

> **REGLA #1 — RPCs EN FREETIER:** Todos los endpoints RPC de Solana operan bajo planes **Free Tier** (Helius, Alchemy, Shyft/GetBlock, QuickNode, ValidationCloud). Cada uno tiene límites durísimos: 10 req/s en Helius, créditos diarios limitados en el resto. **NUNCA** introduzcas bucles de polling intensivos, consultas paralelas masivas, ni modifiques los valores de rate-limiting (`RPC_MAX_TOKENS`, `RPC_REFILL_RATE`) sin autorización explícita. Siempre usa `RpcPoolManager` y respeta las cuarentenas de 60s por 429. Esto aplica SOLO a las conexiones RPC — otros servicios (MongoDB, Redis, VPS) no están limitados por Free Tier.

> **REGLA #2 — JAMÁS BUILD LOCAL:** El código TypeScript **NO se compila localmente**. No ejecutes `npm run build`, `tsc`, `npx tsc`, ni `npm install`. Todo el build ocurre remotamente via **GitHub Actions** (`.github/workflows/deploy.yml`). Escribe TypeScript correcto, haz commit, y empuja. El CI/CD se encarga del resto.

> **REGLA #3 — RAM LIMITADA (VPS DE BAJO PERFIL):** El VPS tiene memoria RAM **extremadamente limitada**. Los procesos PM2 están configurados con límites estrictos: `pulse-ingestion` (512MB heap, 700MB restart), `pulse-workers` (800MB heap, 1000MB restart), `pulse-bot` (128MB heap, 250MB restart). **NUNCA** introduzcas dependencias pesadas, cargues datasets grandes en memoria, ejecutes múltiples procesos hijo simultáneos, ni uses `--max-old-space-size` por encima de los valores actuales. Si necesitas procesar datos grandes, usa streams, cursores de MongoDB con `batchSize`, o procesamiento por lotes. Optimiza siempre para el perfil más bajo de RAM posible.

---

## 1. Core Architectural Constraints

*   **Production Inference Isolation:** Production inference must run *exclusively* in NodeJS/TypeScript. Do not execute Python scripts in production, and do not introduce Python microservices for real-time inference.
*   **Zero-Dependency Evaluator:** The ML inference engine in [ONNXInferenceEngine.ts](file:///root/workspace/master_pump/src/engines/alpha/ONNXInferenceEngine.ts) is implemented as a pure TypeScript tree evaluator that parses JSON tree files. Do not import native Node-gyp C++ packages (like `onnxruntime-node`) unless explicitly requested and validated by the dependency scanning pipeline, as they break cross-architecture CI/CD builds.
*   **Append-Only Event Lake:** The raw events collection (`ImmutableEvent`) is designed as a write-heavy, read-only retrospective data lake. Never write updates or modify historical records in this collection.
*   **Chronological Split Integrity:** When developing models or verification scripts, always split train/validation sets chronologically (temporal split) and apply a 2-hour embargo window between sets to completely prevent lookahead leakages.

---

## 2. Quantitative & Sizing Rules

*   **Sizing Boundary Constraint:** Dynamic position sizes calculated using Kelly must always be clamped between $5\%$ and $15\%$ of active capital to prevent portfolio bankruptcy during volatility shocks.
*   **Profit Factor Definition:** In analytics and reporting, wins are classified as $\text{ROI} > 0\%$ and losses as $\text{ROI} < 0\%$. Do not use high-hurdle proxies (like $\text{ROI} \ge 20\%$) to compute the standard Profit Factor or expectancy metrics, as this biases quantitative logs.

---

## 3. Deployment Workflow (REGLA GLOBAL #2)

*   **NO LOCAL BUILDS — USE GITHUB ACTIONS:** The TypeScript codebase compiles and builds exclusively via GitHub Actions (`.github/workflows/deploy.yml`). **NEVER** run `npm run build`, `tsc`, `npx tsc`, nor `npm install` locally. Write correct TypeScript, stage the files, commit, and push to `main`. The remote CI/CD pipeline handles compilation and PM2 restart automatically. All code generation, dependencies, or changes must be committed directly to trigger remote builds.

---

## 4. RPC Constraints — Free Tier Endpoints (REGLA GLOBAL #1)

*   **RPC FREE TIER — NO UPGRADED PLANS:** All Solana RPC connections use **Free Tier** plans exclusively. This applies ONLY to RPC endpoints, not to MongoDB, Redis, or the VPS itself:
    *   **Helius:** Hard cap of 10 req/s, limited daily credits
    *   **Alchemy:** Limited daily credits
    *   **Shyft/GetBlock:** Limited daily credits
    *   **QuickNode:** Limited daily credits
    *   **ValidationCloud:** Limited daily credits
*   **RPC Rate Limit Protections (DO NOT VIOLATE):**
    *   Never introduce intensive polling loops, heavy parallel queries, or multiple concurrent RPC requests without rate-limiting.
    *   Do NOT modify rate-limiting variables (`RPC_MAX_TOKENS`, `RPC_REFILL_RATE`) to higher values unless explicitly requested and backed by upgraded API plan keys.
    *   Always use `RpcProvider` / `RpcPoolManager` built-in rate-limiting. Handle HTTP 429 errors gracefully with exponential backoff or provider fallback.
    *   Respect the 60-second quarantine cooldown in `RpcPoolManager` — never bypass it.
    *   The `MAX_CONCURRENT_HEAVY_ANALYSIS = 3` semaphore exists specifically to protect free-tier RPCs from saturation.

---

## 5. Sniper Strategy & Engine Filters (DO NOT MODIFY)

*   **Entropy & Liquidity Guards:** The `AlphaScoreEngine` (`AlphaScoreEngine.ts`) implements strict filters for the Sniper Strategy to prevent late entries and bundled rugs. 
    *   **Entropy:** Token entropy MUST be > 1.0 (to avoid developer bundles). Do NOT normalize or alter the entropy math as it breaks this filter.
    *   **Liquidity:** Liquidity MUST be exactly 0 (to catch tokens pre-indexing). Do NOT relax this to `> 0`.
    *   **Age:** Token age MUST be <= 6 seconds.
*   **Signal Throttler:** The daily limit in `SignalThrottler.ts` has been effectively removed (`MAX_HC = 9999`) to allow all perfect `alphaScore = 62` signals to emit. Do NOT re-introduce a low cap without user authorization, as it silences valid signals due to the rigorous sniper filters.
*   **Concurrency:** `SignalThrottler.ts` uses an atomic spinlock in Redis (`attemptCommit`) to prevent race conditions during high-concurrency bursts. Do NOT separate the check and commit phases, and do NOT remove the Redis spinlock.
*   **RPC Quarantines:** `RpcPoolManager.ts` enforces strict 60-second quarantines for endpoints hit with `429` (Rate Limits). Do NOT bypass this quarantine cooldown during the background reset loop.

## 6. Development Workflow Rules

*   **Mandatory Commit and Push:** Every time code modifications are completed and verified on behalf of the user, you MUST proactively commit the changes with a descriptive message and push them to the remote repository. This ensures the CI/CD pipeline and remote sync are always up-to-date without the user having to ask manually.

---

## 7. RAM & Memory Constraints (REGLA GLOBAL #3)

*   **VPS con RAM extremadamente limitada.** Los 3 procesos PM2 tienen límites estrictos que NO deben superarse:

| Proceso | Heap (--max-old-space-size) | Reinicio por memoria |
|---|---|---|
| `pulse-ingestion` | 512MB | 700MB |
| `pulse-workers` | 800MB | 1000MB |
| `pulse-bot` | 128MB | 250MB |

*   **Reglas de memoria obligatorias para toda IA:**
    *   **NUNCA** aumentes `--max-old-space-size` ni `max_memory_restart` en `ecosystem.config.js`.
    *   **NUNCA** introduzcas dependencias npm pesadas sin evaluar su impacto en RAM.
    *   **NUNCA** cargues colecciones enteras de MongoDB en memoria con `.find({}).lean()` sin `batchSize` o cursores.
    *   **NUNCA** ejecutes múltiples procesos hijo simultáneos (spawn, exec, fork) sin control de concurrencia.
    *   Para procesar grandes volúmenes de datos, usa **streams**, **cursores de MongoDB con `batchSize`**, o **procesamiento por lotes (chunked)**.
    *   Usa `memMonitor.ts` para verificar el consumo y `process.memoryUsage()` antes de operaciones pesadas.
    *   Si una feature nueva requiere >100MB adicionales, consulta primero con el usuario.

*   **El VPS ejecuta MongoDB + Redis + 3 procesos Node.js simultáneamente.** Cualquier fuga de memoria o pico puede causar OOM kill y tumbar todo el sistema. Optimiza siempre para el perfil más bajo posible.

---

## 8. Git Credentials

*   **GitHub Personal Access Token (PAT):**
    The current active token for repository operations (e.g., `git push`) is:
    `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`
    Always use this token when updating remote URLs or interacting with GitHub.
