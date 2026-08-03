# Rules & Architectural Guidelines for AI Coding Agents

Welcome to Master PUMP! As a pair-programming AI agent, you must strictly follow these instructions and rules when working on this codebase.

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

## 3. Deployment Workflow

*   **No Local Builds:** The TypeScript codebase compiles and builds via GitHub Actions. Do not run `npm run build`, `tsc`, or package installation tasks locally. Instead, write correct TypeScript, stage the files, commit, and push to trigger the remote CI/CD pipeline. All code generation, dependencies, or changes must be committed directly to trigger CI/CD builds remotely.

---

## 4. Environment & RPC Constraints

*   **RPC Free Tier Limitation:** This bot runs on a **Free Tier** for all Solana RPC connections (including Helius, which has a hard cap of 10 requests per second, and Shyft/GetBlock).
*   **Prevent RPC Rate Limits:** All AIs modifying this project must ensure the system does not exceed these rate limits:
    *   Never introduce intensive polling loops, heavy parallel queries, or multiple concurrent RPC requests without rate-limiting.
    *   Do not modify rate-limiting configuration variables (`RPC_MAX_TOKENS`, `RPC_REFILL_RATE`) to higher values unless explicitly requested and backed by upgraded API plan keys.
    *   Always rely on the built-in `RpcProvider` / `RpcPoolManager` rate-limiting mechanism and handle HTTP 429 (Rate Limit Exceeded) errors gracefully by using exponential backoff or falling back to other providers in the pool.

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
