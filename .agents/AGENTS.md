# Rules & Architectural Guidelines for AI Coding Agents

Welcome to Master PUMP! As a pair-programming AI agent, you must strictly follow these instructions and rules when working on this codebase.

---

## ⚠️ ARQUITECTURA ACTUAL: SOLO FOMO ESTÁ ACTIVO

> **ÚNICO PROYECTO ACTIVO:** El sistema actual es **FOMO** (smart-money / copy-trading por feed). Todo lo demás es **legacy retirado**. No lo trates como activo.

### Proyecto activo (FOMO)

El pipeline de señales es:

```
fomo-scraper  →  fomo-resolver-api  →  FomoFeedSignalSource  →  ConvergenceDetector  →  FomoAlertService  →  Telegram
```

- **`pulse-fomo`** — motor principal de señales FOMO (`src/engines/fomo/`).
- **`fomo-scraper`** — scraper headless que observa los swaps del feed (`scripts/fomo-headless-scraper.js`).
- **`fomo-resolver-api`** — API standalone de resolución handle→wallet (`standalone_fomo_api.js`).
- **`pulse-bot`** — bot de Telegram (menús, top traders, watchlist).
- **`pulse-crons`** — cron jobs (ROI tracker, daily winners, observabilidad).

### Proyectos RETIRADOS (NO activos — no los re-implementes)

- **Alpha Scoring (motor ML V3.1):** `AlphaScoreEngine`, `ONNXInferenceEngine`, `TimeSeriesFeatureExtractor`, `OrderFlowImbalanceAnalyzer`, `ExecutionEngine`. El directorio `src/engines/alpha/` **fue eliminado**. El campo `alphaScore` fue eliminado del modelo `Token`. No existe cola `pulse-alpha-scoring` ni proceso que lo compute.
- **`pulse-ingestion` / `pulse-workers`:** procesos legacy de la arquitectura anterior (BullMQ de análisis). **Ya no existen en PM2** — ver `ecosystem.config.js` (solo contiene los procesos FOMO).

---

## ⚠️ 4 REGLAS GLOBALES INQUEBRANTABLES (LEER ANTES DE EMPEZAR)

> **REGLA #0 — COMUNICACIÓN SIEMPRE EN ESPAÑOL (OBLIGATORIO):**
> 🔴 **EL AGENTE DEBE COMUNICARSE SIEMPRE CON EL USUARIO EN IDIOMA ESPAÑOL.** Todo mensaje, explicación, reporte, resumen, diagnóstico o respuesta visible al usuario debe redactarse en español (excepto: código, identificadores, mensajes de error literales y nombres de archivos, que se reproducen tal cual). Esta regla aplica SIEMPRE, sin importar el idioma en que esté escrita la documentación interna, los comentarios del código o los prompts del sistema. Si el usuario escribe en otro idioma, responde en español de todas formas (a menos que el usuario pida explícitamente otro idioma para una traducción puntual).

> **REGLA #1 — RPCs EN FREETIER:** Todos los endpoints RPC de Solana operan bajo planes **Free Tier** (Helius, Alchemy, Shyft/GetBlock, QuickNode, ValidationCloud). Cada uno tiene límites durísimos: 10 req/s en Helius, créditos diarios limitados en el resto. **NUNCA** introduzcas bucles de polling intensivos, consultas paralelas masivas, ni modifiques los valores de rate-limiting (`RPC_MAX_TOKENS`, `RPC_REFILL_RATE`) sin autorización explícita. Siempre usa `RpcPoolManager` y respeta las cuarentenas de 60s por 429. Esto aplica SOLO a las conexiones RPC — otros servicios (MongoDB, Redis, VPS) no están limitados por Free Tier.

> **REGLA #2 — PROHIBIDO EL BUILD LOCAL (NO EMITIR `dist/` NI COMPILAR EN EL SERVIDOR):**
> ⛔ **NO SE HACE BUILD LOCALMENTE.**
> ⛔ **ESTÁ ESTRICTAMENTE PROHIBIDO EJECUTAR `npm run build` o `tsc` (sin `--noEmit`) EN ESTA INSTANCIA / VPS.**
> 🚀 **TODO EL DESPLIEGUE SE HACE EXCLUSIVAMENTE A TRAVÉS DEL WORKFLOW DE GITHUB ACTIONS (`.github/workflows/deploy.yml`).**
> Cuando un desarrollador o agente IA realiza cambios en el código TypeScript:
> 1. Solo se permite verificar tipos con `npx tsc --noEmit` (sin emitir archivos).
> 2. Se hace `git add .`, `git commit` y `git push origin main`.
> 3. El runner de GitHub Actions compila el proyecto en sus propios servidores y sincroniza los artefactos vía SSH a la instancia para reiniciar PM2.

> **REGLA #3 — RAM LIMITADA (VPS DE BAJO PERFIL):** El VPS tiene memoria RAM **extremadamente limitada**. Los procesos PM2 están configurados con límites estrictos (ver `ecosystem.config.js`): `pulse-fomo` (128MB heap, 192MB restart), `pulse-crons` (128MB heap, 192MB restart), `pulse-bot` (96MB heap, 160MB restart), `fomo-resolver-api` (96MB heap, 160MB restart). **NUNCA** introduzcas dependencias pesadas, cargues datasets grandes en memoria, ejecutes múltiples procesos hijo simultáneos, ni uses `--max-old-space-size` por encima de los valores actuales. Si necesitas procesar datos grandes, usa streams, cursores de MongoDB con `batchSize`, o procesamiento por lotes. Optimiza siempre para el perfil más bajo de RAM posible.

---

## 1. Core Architectural Constraints

*   **Production Inference Isolation:** Production inference must run *exclusively* in NodeJS/TypeScript. Do not execute Python scripts in production, and do not introduce Python microservices for real-time inference.
*   **Append-Only Event Lake:** The raw events collection (`ImmutableEvent`) is designed as a write-heavy, read-only retrospective data lake. Never write updates or modify historical records in this collection.
*   **Chronological Split Integrity:** When developing models or verification scripts, always split train/validation sets chronologically (temporal split) and apply a 2-hour embargo window between sets to completely prevent lookahead leakages.

---

## 2. Quantitative & Sizing Rules

*   **Sizing Boundary Constraint:** Dynamic position sizes calculated using Kelly must always be clamped between $5\%$ and $15\%$ of active capital to prevent portfolio bankruptcy during volatility shocks.
*   **Profit Factor Definition:** In analytics and reporting, wins are classified as $\text{ROI} > 0\%$ and losses as $\text{ROI} < 0\%$. Do not use high-hurdle proxies (like $\text{ROI} \ge 20\%$) to compute the standard Profit Factor or expectancy metrics, as this biases quantitative logs.

---

## 3. Deployment Workflow (REGLA GLOBAL #2 INQUEBRANTABLE)

*   ⛔ **CERO BUILDS LOCALES EN EL VPS / SERVIDOR:**
    *   **NUNCA** ejecutes `npm run build` ni `tsc` dentro de este servidor.
    *   Cualquier comando que genere o sobreescriba `dist/` localmente ensucia el entorno e invalida el ciclo de vida gestionado por CI/CD.
    *   La única validación local permitida es: `npx tsc --noEmit` (solo chequeo estático de tipos, no emite código ni consume disco).
*   🚀 **TODO EL DESPLIEGUE SE HACE A TRAVÉS DEL WORKFLOW DE GITHUB ACTIONS:**
    *   Todo cambio se envía con `git commit` y `git push origin main`.
    *   El archivo `.github/workflows/deploy.yml` es el único responsable de compilar el código TypeScript en los runners de GitHub, limpiar remotamente `dist/`, transferir los binarios compilados y reiniciar los procesos PM2 con `--env production`.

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
    *   Always use `RpcPoolManager` built-in rate-limiting. Handle HTTP 429 errors gracefully with exponential backoff or provider fallback.
    *   Respect the 60-second quarantine cooldown in `RpcPoolManager` — never bypass it.
    *   The `MAX_CONCURRENT_HEAVY_ANALYSIS = 3` semaphore exists specifically to protect free-tier RPCs from saturation.

---

## 5. FOMO Signal Pipeline (ACTIVO — respeta su heurística)

El pipeline FOMO es la única fuente de señales. Reglas clave que NO debes romper:

*   **FIRST BUY per (trader, token):** solo el primer BUY observado de cada `(handle, tokenMint)` genera señal; recompras/DCA se ignoran (`FomoFirstBuy` con índice único).
*   **Scoring informativo:** el score/Confianza se muestra pero **no** bloquea señales. La señal se dispara por convergencia de compradores verificados, no por umbral de score.
*   **Safety gate (1 vez/token):** `deployerRisk != HIGH` y `bundledSupply <= 80%`.
*   **Identidad:** `FomoIdentity` = AUTHORITY, `IdentityCorrelation` = EVIDENCE. La señal proviene del FOMO feed, no de copy-trading on-chain (`FomoWalletMonitor` desactivado por defecto).
*   **Persistencia:** MongoDB + PM2 + arquitectura existente. No introducir Redis/Kafka/BullMQ nuevos.

---

## 6. Development Workflow Rules

*   **Mandatory Commit and Push:** Every time code modifications are completed and verified on behalf of the user, you MUST proactively commit the changes with a descriptive message and push them to the remote repository. This ensures the CI/CD pipeline and remote sync are always up-to-date without the user having to ask manually.

---

## 7. RAM & Memory Constraints (REGLA GLOBAL #3)

*   **VPS con RAM extremadamente limitada.** Los procesos PM2 tienen límites estrictos que NO deben superarse (ver `ecosystem.config.js`):

| Proceso | Heap (--max-old-space-size) | Reinicio por memoria |
|---|---|---|
| `pulse-fomo` | 128MB | 192MB |
| `pulse-crons` | 128MB | 192MB |
| `pulse-bot` | 96MB | 160MB |
| `fomo-resolver-api` | 96MB | 160MB |

*   **Reglas de memoria obligatorias para toda IA:**
    *   **NUNCA** aumentes `--max-old-space-size` ni `max_memory_restart` en `ecosystem.config.js`.
    *   **NUNCA** introduzcas dependencias npm pesadas sin evaluar su impacto en RAM.
    *   **NUNCA** cargues colecciones enteras de MongoDB en memoria con `.find({}).lean()` sin `batchSize` o cursores.
    *   **NUNCA** ejecutes múltiples procesos hijo simultáneos (spawn, exec, fork) sin control de concurrencia.
    *   Para procesar grandes volúmenes de datos, usa **streams**, **cursores de MongoDB con `batchSize`**, o **procesamiento por lotes (chunked)**.
    *   Si una feature nueva requiere >100MB adicionales, consulta primero con el usuario.

*   **El VPS ejecuta MongoDB + Redis + los procesos Node.js de FOMO simultáneamente.** Cualquier fuga de memoria o pico puede causar OOM kill y tumbar todo el sistema. Optimiza siempre para el perfil más bajo posible.

---

## 8. Git Credentials

*   **GitHub Personal Access Token (PAT):**
    The current active token for repository operations (e.g., `git push`) is:
    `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`
    Always use this token when updating remote URLs or interacting with GitHub.
