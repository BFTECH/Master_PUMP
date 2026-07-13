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

*   **No Local Builds:** The TypeScript codebase compiles and builds via GitHub Actions. Do not run `npm run build`, `tsc`, or package installation tasks locally. Instead, write correct TypeScript, stage the files, commit, and push to trigger the remote CI/CD pipeline.
