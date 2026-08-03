import os
import datetime
import numpy as np
import pandas as pd
import pymongo
import xgboost as xgb
import shap
import optuna
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from sklearn.metrics import precision_recall_curve, average_precision_score, brier_score_loss
from sklearn.calibration import calibration_curve

# Prevent optuna logs from spamming stdout
optuna.logging.set_verbosity(optuna.logging.WARNING)

# Settings
MIN_COVERAGE = 0.10
MIN_PROFIT_FACTOR = 1.3
MAX_DRAWDOWN = 35.0

def calculate_portfolio_drawdown(rois):
    if len(rois) == 0:
        return 0.0
    capital = 100.0
    equity_curve = [capital]
    for r in rois:
        capital += r / 100.0
        equity_curve.append(capital)
    equity_curve = np.array(equity_curve)
    peaks = np.maximum.accumulate(equity_curve)
    drawdowns = (peaks - equity_curve) / peaks * 100.0
    return min(100.0, np.max(drawdowns))

def calculate_ece(y_true, y_prob, n_bins=10):
    bin_boundaries = np.linspace(0, 1, n_bins + 1)
    ece = 0.0
    for m in range(n_bins):
        bin_lower = bin_boundaries[m]
        bin_upper = bin_boundaries[m + 1]
        in_bin = (y_prob >= bin_lower) & (y_prob < bin_upper)
        prop_in_bin = np.mean(in_bin)
        if prop_in_bin > 0:
            accuracy_in_bin = np.mean(y_true[in_bin])
            confidence_in_bin = np.mean(y_prob[in_bin])
            ece += prop_in_bin * np.abs(accuracy_in_bin - confidence_in_bin)
    return ece

def run_optimization():
    experiment_id = f"EXP_{datetime.datetime.now().strftime('%Y_%m_%d_%H%M%S')}"
    print("=======================================================")
    print(f"          INICIANDO EXPERIMENTO ROBUSTO: {experiment_id}        ")
    print("=======================================================")
    
    feature_cols = [
        'momentumScore', 'qualityScore', 'sustainabilityScore', 
        'retention', 'sellPressure', 'churn', 
        'organicGrowth', 'devScore', 'smartMoneyCount',
        'velocity_30s_pct', 'velocity_50swaps_pct', 'acceleration_30s_pct',
        'sell_acceleration_30s', 'ewma_10', 'ewma_30', 'ewma_60', 'ewma_120',
        'shannon_entropy', 'hhi_holdings', 'ofi_30s_pct', 'ofi_100swaps_pct',
        'avg_holder_bayesian_score', 'median_holder_survival_days', 'smart_money_ratio'
    ]

    print("Conectando a MongoDB...")
    client = pymongo.MongoClient("mongodb://127.0.0.1:27017/")
    db = client["master_pump"]
    
    print("Recuperando colecciones con proyección de memoria eficiente...")
    # Restrict projection to save RAM
    snap_projection = {
        "_id": 0,
        "mint": 1,
        "timestamp": 1
    }
    for col in feature_cols:
        snap_projection[f"features.{col}"] = 1

    snapshots_cursor = db.featuresnapshots.find({}, snap_projection)
    traces_cursor = db.decisiontraces.find(
        {"needsRoiResolution": False}, 
        {"_id": 0, "token": 1, "roi24h": 1, "tokenAgeAtDecisionMs": 1, "liquidityAtDecision": 1}
    )
    
    snaps_df = pd.DataFrame([
        {
            "mint": s["mint"],
            "timestamp": s["timestamp"],
            **s.get("features", {})
        }
        for s in snapshots_cursor
    ])
    
    traces_df = pd.DataFrame([
        {
            "mint": t["token"],
            "roi24h": t.get("roi24h", -100.0),
            "age_ms": t.get("tokenAgeAtDecisionMs", 0.0),
            "liquidity": t.get("liquidityAtDecision", 0.0) / 150.0 # conversion proxy USD -> SOL
        }
        for t in traces_cursor if "token" in t
    ])
    
    print(f"Snapshots recuperados: {len(snaps_df)} | Traces recuperadas: {len(traces_df)}")
    if len(snaps_df) == 0 or len(traces_df) == 0:
        print("❌ Error: Colecciones vacías en la base de datos.")
        return
        
    # Merge on mint
    df = pd.merge(snaps_df, traces_df, on="mint", how="inner")
    if len(df) == 0:
        print("❌ Error: Cero registros coincidentes tras merge.")
        return
        
    print(f"Registros coincidentes (Merge): {len(df)}")
    
    # Sort chronologically
    df = df.sort_values(by="timestamp").reset_index(drop=True)
    
    # 1. Non-linear Slippage and Net ROI Calculation
    order_size = 1.0 # SOL
    k = 0.12
    alpha = 0.75
    effective_liq = np.maximum(df["liquidity"].values, 0.1)
    slippage = k * (order_size / effective_liq) ** alpha
    df["slippage"] = np.minimum(slippage * 100.0, 100.0)
    df["net_roi"] = np.clip(df["roi24h"] - df["slippage"] - 1.0, -100.0, 1000.0) # 1.0% Fixed commission and capped at 1000% ROI
    
    # Clean features
    for col in feature_cols:
        df[col] = pd.to_numeric(df[col], errors='coerce').fillna(0.0)
        
    X = df[feature_cols]
    y = (df['net_roi'] >= 20.0).astype(int) # Win defined on NET ROI
    
    artifacts_dir = "/root/.gemini/antigravity-ide/brain/aeebbd9d-2492-49dd-b923-7c2153b74de7"
    os.makedirs(artifacts_dir, exist_ok=True)

    # 2. Split Data: Train (60%) / Validation (20%) / Holdout (20%)
    total_len = len(df)
    train_idx = int(total_len * 0.60)
    val_idx = train_idx + int(total_len * 0.20)
    
    df_train = df.iloc[0:train_idx]
    df_val = df.iloc[train_idx:val_idx]
    df_holdout = df.iloc[val_idx:]
    
    X_train, y_train = X.iloc[0:train_idx], y.iloc[0:train_idx]
    X_val, y_val = X.iloc[train_idx:val_idx], y.iloc[train_idx:val_idx]
    X_holdout, y_holdout = X.iloc[val_idx:], y.iloc[val_idx:]
    
    print(f"Data Split: Train={len(df_train)} | Val={len(df_val)} | Holdout={len(df_holdout)}")
    
    # Train current model
    model = xgb.XGBClassifier(
        n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, eval_metric="logloss", n_jobs=1
    )
    model.fit(X_train, y_train)
    
    # Predict probabilities for Validation and Holdout Sets
    probs_val = model.predict_proba(X_val)[:, 1]
    probs_holdout = model.predict_proba(X_holdout)[:, 1]

    # Calculate validation and holdout Brier Score
    val_brier = brier_score_loss(y_val, probs_val)
    holdout_brier = brier_score_loss(y_holdout, probs_holdout)

    # Train a prior model (on first 799 training samples) to compute previous SHAP ranks
    prior_train_size = min(799, len(X_train))
    prior_model = xgb.XGBClassifier(
        n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, eval_metric="logloss", n_jobs=1
    )
    prior_model.fit(X_train.iloc[0:prior_train_size], y_train.iloc[0:prior_train_size])
    probs_holdout_prior = prior_model.predict_proba(X_holdout)[:, 1]

    # 3. Optuna Study on Validation Set
    print("\nIniciando optimización de Optuna...")
    
    def objective(trial):
        min_age_seconds = trial.suggest_int("min_age_seconds", 30, 180)
        min_liquidity_sol = trial.suggest_float("min_liquidity_sol", 1.0, 5.0)
        min_momentum = trial.suggest_float("min_momentum", 0.15, 0.45)
        min_prob_threshold = trial.suggest_float("min_prob_threshold", 0.10, 0.70)
        
        val_ages = df_val["age_ms"] / 1000.0
        val_liq = df_val["liquidity"]
        val_mom = df_val["momentumScore"]
        val_roi = df_val["net_roi"].values
        
        matches = (
            (val_ages >= min_age_seconds) & 
            (val_liq >= min_liquidity_sol) & 
            (val_mom >= min_momentum) & 
            (probs_val >= min_prob_threshold)
        )
        
        alerted_rois = val_roi[matches]
        num_trades = len(alerted_rois)
        
        if num_trades == 0:
            return -500.0
            
        mean_roi = np.mean(alerted_rois)
        std_roi = np.std(alerted_rois)
        
        # Calculate Lower Bound of 95% Confidence Interval
        se = std_roi / np.sqrt(num_trades) if num_trades > 1 else std_roi
        score = mean_roi - 1.96 * se
        
        # Penalize constraints with soft penalties
        coverage = num_trades / len(df_val)
        wins = alerted_rois[alerted_rois >= 20.0]
        losses = alerted_rois[alerted_rois < 20.0]
        pf = sum(wins) / abs(sum(losses)) if sum(losses) != 0 else (sum(wins) if sum(wins) > 0 else 1.0)
        max_dd = calculate_portfolio_drawdown(alerted_rois)
        
        penalty = 0.0
        if coverage < MIN_COVERAGE:
            penalty += ((MIN_COVERAGE - coverage) / MIN_COVERAGE) ** 2 * 100.0
        if max_dd > MAX_DRAWDOWN:
            penalty += ((max_dd - MAX_DRAWDOWN) / MAX_DRAWDOWN) ** 2 * 100.0
        if pf < MIN_PROFIT_FACTOR:
            penalty += ((MIN_PROFIT_FACTOR - pf) / MIN_PROFIT_FACTOR) ** 2 * 100.0
            
        final_score = score - penalty
        
        trial.set_user_attr("coverage", coverage)
        trial.set_user_attr("total_trades", num_trades)
        trial.set_user_attr("total_wins", len(wins))
        trial.set_user_attr("global_expectancy", mean_roi)
        trial.set_user_attr("profit_factor", pf)
        trial.set_user_attr("max_dd", max_dd)
        trial.set_user_attr("uncertainty_score", score)
        
        return final_score

    class EarlyStoppingCallback:
        def __init__(self, patience=50, min_delta=1e-4):
            self.patience = patience
            self.min_delta = min_delta
            self.best_value = None
            self.no_improve_trials = 0

        def __call__(self, study, trial):
            if study.best_value is None:
                return
            if self.best_value is None:
                self.best_value = study.best_value
                return
            
            if study.best_value > self.best_value + self.min_delta:
                self.best_value = study.best_value
                self.no_improve_trials = 0
            else:
                self.no_improve_trials += 1
                if self.no_improve_trials >= self.patience:
                    study.stop()

    n_trials = 300
    patience = max(30, int(0.15 * n_trials))
    early_stopping = EarlyStoppingCallback(patience=patience)

    study = optuna.create_study(direction="maximize")
    study.optimize(objective, n_trials=n_trials, callbacks=[early_stopping])
    
    best_params = study.best_params
    print(f"Optimizacion completada. Mejor combinacion de parametros:")
    for k, v in best_params.items():
        print(f"  - {k}: {v}")
        
    best_age = best_params["min_age_seconds"]
    best_liq = best_params["min_liquidity_sol"]
    best_mom = best_params["min_momentum"]
    best_prob = best_params["min_prob_threshold"]

    # 4. Compile stats for Validation Set
    val_ages = df_val["age_ms"] / 1000.0
    val_liq = df_val["liquidity"]
    val_mom = df_val["momentumScore"]
    val_roi = df_val["net_roi"].values
    
    val_matches = (
        (val_ages >= best_age) & 
        (val_liq >= best_liq) & 
        (val_mom >= best_mom) & 
        (probs_val >= best_prob)
    )
    
    val_alerted_rois = val_roi[val_matches]
    val_num_trades = len(val_alerted_rois)
    val_wins = val_alerted_rois[val_alerted_rois >= 20.0]
    val_losses = val_alerted_rois[val_alerted_rois < 20.0]
    val_wr = len(val_wins) / val_num_trades if val_num_trades > 0 else 0.0
    val_expectancy = np.mean(val_alerted_rois) if val_num_trades > 0 else 0.0
    val_pf = sum(val_wins) / abs(sum(val_losses)) if sum(val_losses) != 0 else (sum(val_wins) if sum(val_wins) > 0 else 1.0)
    val_dd = calculate_portfolio_drawdown(val_alerted_rois)
    val_ece = calculate_ece(y_val, probs_val)

    # 5. Single evaluation on HOLDOUT SET (Out-of-Sample)
    holdout_ages = df_holdout["age_ms"] / 1000.0
    holdout_liq = df_holdout["liquidity"]
    holdout_mom = df_holdout["momentumScore"]
    holdout_roi = df_holdout["net_roi"].values
    
    holdout_matches = (
        (holdout_ages >= best_age) & 
        (holdout_liq >= best_liq) & 
        (holdout_mom >= best_mom) & 
        (probs_holdout >= best_prob)
    )
    
    holdout_alerted_rois = holdout_roi[holdout_matches]
    holdout_num_trades = len(holdout_alerted_rois)
    holdout_wins = holdout_alerted_rois[holdout_alerted_rois >= 20.0]
    holdout_losses = holdout_alerted_rois[holdout_alerted_rois < 20.0]
    holdout_wr = len(holdout_wins) / holdout_num_trades if holdout_num_trades > 0 else 0.0
    holdout_expectancy = np.mean(holdout_alerted_rois) if holdout_num_trades > 0 else 0.0
    holdout_pf = sum(holdout_wins) / abs(sum(holdout_losses)) if sum(holdout_losses) != 0 else (sum(holdout_wins) if sum(holdout_wins) > 0 else 1.0)
    holdout_dd = calculate_portfolio_drawdown(holdout_alerted_rois)
    holdout_ece = calculate_ece(y_holdout, probs_holdout)
    
    # Calculate Prediction PSI (Laplace smoothed & reference-quantiled)
    def calculate_psi(arr1, arr2, num_bins=10):
        if len(arr1) == 0 or len(arr2) == 0:
            return 0.0
        arr1 = arr1[np.isfinite(arr1)]
        arr2 = arr2[np.isfinite(arr2)]
        if len(arr1) == 0 or len(arr2) == 0:
            return 0.0
            
        percentiles = np.linspace(0, 100, num_bins + 1)
        bins = np.percentile(arr1, percentiles)
        bins = np.unique(bins)
        if len(bins) < 2:
            if arr1.shape == arr2.shape and np.allclose(arr1, arr2):
                return 0.0
            return 1.0
            
        # Extend outer edges to cover arr2 values safely
        bins[0] = min(bins[0], arr2.min() if len(arr2) > 0 else bins[0]) - 1e-5
        bins[-1] = max(bins[-1], arr2.max() if len(arr2) > 0 else bins[-1]) + 1e-5
        
        cnt1, _ = np.histogram(arr1, bins=bins)
        cnt2, _ = np.histogram(arr2, bins=bins)
        
        # Laplace smoothing
        p1 = (cnt1 + 1e-4) / (len(arr1) + 1e-4 * len(cnt1))
        p2 = (cnt2 + 1e-4) / (len(arr2) + 1e-4 * len(cnt2))
        
        # Re-normalize to guarantee sum == 1.0
        p1 /= np.sum(p1)
        p2 /= np.sum(p2)
        
        return np.sum((p1 - p2) * np.log(p1 / p2))

    prediction_psi = calculate_psi(probs_holdout_prior, probs_holdout)

    # Calculate Accepted Trade PSI (Opportunity Drift)
    matches_prior = (
        (holdout_ages >= best_age) & 
        (holdout_liq >= best_liq) & 
        (holdout_mom >= best_mom) & 
        (probs_holdout_prior >= best_prob)
    )
    prior_accepted_probs = probs_holdout_prior[matches_prior]
    current_accepted_probs = probs_holdout[holdout_matches]
    if len(prior_accepted_probs) > 2 and len(current_accepted_probs) > 2:
        accepted_trade_psi = calculate_psi(prior_accepted_probs, current_accepted_probs)
    else:
        accepted_trade_psi = 0.0

    # Estimate EV Decay and Model Half-Life
    h_chunk_size = len(df_holdout) // 4
    block_evs = []
    block_days = []
    half_life_val = "Stable (No decay)"
    try:
        holdout_times = pd.to_datetime(df_holdout["timestamp"])
        start_time = holdout_times.iloc[0]
        
        for idx_b in range(4):
            b_start = idx_b * h_chunk_size
            b_end = (idx_b + 1) * h_chunk_size if idx_b < 3 else len(df_holdout)
            
            b_df = df_holdout.iloc[b_start:b_end]
            b_probs = probs_holdout[b_start:b_end]
            b_ages = b_df["age_ms"] / 1000.0
            b_liq = b_df["liquidity"]
            b_mom = b_df["momentumScore"]
            b_roi = b_df["net_roi"].values
            
            b_matches = (
                (b_ages >= best_age) & 
                (b_liq >= best_liq) & 
                (b_mom >= best_mom) & 
                (b_probs >= best_prob)
            )
            
            b_rois = b_roi[b_matches]
            b_ev = np.mean(b_rois) if len(b_rois) > 0 else 0.0
            block_evs.append(b_ev)
            
            b_mean_time = holdout_times.iloc[b_start:b_end].mean()
            days_offset = (b_mean_time - start_time).total_seconds() / 86400.0
            block_days.append(days_offset)
            
        if len(block_evs) >= 2:
            m_slope, c_intercept = np.polyfit(block_days, block_evs, 1)
            if m_slope < 0:
                cross_zero_day = -c_intercept / m_slope
                half_life_val = f"{cross_zero_day:.2f} days"
            else:
                half_life_val = "Stable / Increasing EV"
    except Exception as e:
        print(f"Error computing Half-Life: {e}")

    # Entropy of predicted probabilities (10 bins)
    counts, _ = np.histogram(probs_holdout, bins=np.linspace(0, 1, 11))
    p = counts / len(probs_holdout)
    p = p[p > 0]
    pred_entropy = -np.sum(p * np.log2(p))
    
    print("\n=======================================================")
    print("                EVALUACIÓN EN HOLDOUT (OUT-OF-SAMPLE)   ")
    print("=======================================================")
    print(f"  - Operaciones Holdout: {holdout_num_trades}")
    print(f"  - Win Rate Holdout   : {holdout_wr*100:.2f}%")
    print(f"  - Expectancy Holdout : {holdout_expectancy:.2f}%")
    print(f"  - Profit Factor      : {holdout_pf:.2f}")
    print(f"  - Drawdown Holdout   : {holdout_dd:.2f}%")
    print(f"  - ECE Holdout        : {holdout_ece:.4f}")
    print(f"  - Brier Holdout      : {holdout_brier:.4f}")
    print(f"  - Prediction PSI     : {prediction_psi:.4f}")
    print(f"  - Accepted Trade PSI : {accepted_trade_psi:.4f}")
    print(f"  - Model Half-Life    : {half_life_val}")
    print(f"  - Preds Entropy      : {pred_entropy:.4f}")
    
    # Automated Rejection Criteria
    rejected = False
    rejection_reasons = []
    if holdout_pf < 1.0:
        rejected = True
        rejection_reasons.append(f"Profit Factor < 1.0 (PF={holdout_pf:.2f})")
    if holdout_ece > val_ece * 1.20:
        rejected = True
        rejection_reasons.append(f"ECE degradado > 20% (Holdout ECE={holdout_ece:.4f} vs Val ECE={val_ece:.4f})")
        
    if rejected:
        decision_status = "❌ RECHAZADO (Auto-rejection triggered)"
        print(f"\nDECISIÓN FINAL: {decision_status}")
        print("Razones de rechazo:")
        for r in rejection_reasons:
            print(f"  - {r}")
    else:
        decision_status = "✅ APROBADO (Cumple criterios de holdout)"
        print(f"\nDECISIÓN FINAL: {decision_status}")

    # 6. Monte Carlo Simulations on Holdout Set (10,000 runs, full shuffle)
    print("\nEjecutando simulaciones Monte Carlo (10k iteraciones)...")
    if holdout_num_trades >= 2:
        n_mc = 10000
        losing_streaks = []
        capital_runs = []
        for _ in range(n_mc):
            shuffled = np.random.permutation(holdout_alerted_rois)
            capital = np.cumsum(shuffled)
            capital_runs.append(capital)
            
            # Loss streak
            max_streak = 0
            curr_streak = 0
            for r in shuffled:
                if r < 20.0:
                    curr_streak += 1
                    max_streak = max(max_streak, curr_streak)
                else:
                    curr_streak = 0
            losing_streaks.append(max_streak)
            
        median_streak = np.median(losing_streaks)
        p95_streak = np.percentile(losing_streaks, 95)
        
        # Bootstrap returns
        bootstrap_returns = []
        for _ in range(n_mc):
            boot_sample = np.random.choice(holdout_alerted_rois, size=holdout_num_trades, replace=True)
            bootstrap_returns.append(np.sum(boot_sample))
            
        p5_return = np.percentile(bootstrap_returns, 5)
        p95_return = np.percentile(bootstrap_returns, 95)
    else:
        median_streak = p95_streak = p5_return = p95_return = 0.0
        capital_runs = []
        print("Muestras insuficientes para simulación Monte Carlo.")

    # 7. Charting
    # A. Equity Curve Plot
    try:
        plt.figure(figsize=(10, 6))
        if len(capital_runs) > 0:
            for run in capital_runs[:100]: # Plot 100 paths
                plt.plot(run, color='gray', alpha=0.08)
            mean_run = np.mean(capital_runs, axis=0)
            plt.plot(mean_run, color='blue', linewidth=2.5, label='Retorno Medio (MC)')
        
        # Real cumulative return timeline (sequential)
        plt.plot(np.cumsum(holdout_alerted_rois), color='red', linewidth=3, label='Trayectoria Histórica Real')
        plt.title('Equity Curve (Holdout Out-of-Sample) con 10k Monte Carlo')
        plt.xlabel('Número de Operaciones')
        plt.ylabel('Retorno Acumulado Neto (%)')
        plt.legend()
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "equity_curve.png"))
        plt.close('all')
        print("Equity Curve guardada en los artefactos.")
    except Exception as e:
        print(f"Error graficando Equity Curve: {e}")

    # B. Moonshot Recall Curve Plot
    try:
        prob_steps = np.linspace(0.05, 0.95, 30)
        recalls = []
        expectancies = []
        trade_counts = []
        pfs = []
        
        # Define moonshot as net_roi >= 100.0%
        moonshots_idx = (df_holdout["net_roi"] >= 100.0).values
        total_moonshots = sum(moonshots_idx)
        
        for p_thresh in prob_steps:
            matches_sweep = (
                (holdout_ages >= best_age) & 
                (holdout_liq >= best_liq) & 
                (holdout_mom >= best_mom) & 
                (probs_holdout >= p_thresh)
            )
            
            sweep_rois = holdout_roi[matches_sweep]
            trade_counts.append(len(sweep_rois))
            
            if len(sweep_rois) > 0:
                expectancies.append(np.mean(sweep_rois))
                captured_moonshots = sum(df_holdout["net_roi"][matches_sweep] >= 100.0)
                recalls.append(captured_moonshots / total_moonshots if total_moonshots > 0 else 0.0)
                
                sw_wins = sweep_rois[sweep_rois >= 20.0]
                sw_losses = sweep_rois[sweep_rois < 20.0]
                pf_sweep = sum(sw_wins) / abs(sum(sw_losses)) if sum(sw_losses) != 0 else (sum(sw_wins) if sum(sw_wins) > 0 else 1.0)
                pfs.append(np.minimum(pf_sweep, 20.0)) # cap at 20 for plot stability
            else:
                expectancies.append(0.0)
                recalls.append(0.0)
                pfs.append(0.0)
                
        fig, ax1 = plt.subplots(figsize=(10, 6))
        ax2 = ax1.twinx()
        
        ax1.plot(prob_steps, recalls, 'g-', linewidth=2.5, label='Recall de Moonshots (>=100% ROI)')
        ax1.plot(prob_steps, pfs, 'b--', linewidth=2, label='Profit Factor')
        ax2.plot(prob_steps, expectancies, 'r-.', linewidth=2, label='Expectancy por Trade (%)')
        
        ax1.set_xlabel('Umbral de Probabilidad del Clasificador')
        ax1.set_ylabel('Recall / Profit Factor', color='b')
        ax2.set_ylabel('Expectancy (%)', color='r')
        
        plt.title('Curva de Cobertura y Captura de Moonshots (Holdout)')
        lines1, labels1 = ax1.get_legend_handles_labels()
        lines2, labels2 = ax2.get_legend_handles_labels()
        ax1.legend(lines1 + lines2, labels1 + labels2, loc='upper right')
        
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "moonshot_recall.png"))
        plt.close('all')
        print("Curva de Moonshot Recall guardada en los artefactos.")
    except Exception as e:
        print(f"Error generando curva Moonshot: {e}")

    # C. Calibration Curve
    try:
        prob_true, prob_pred = calibration_curve(y_holdout, probs_holdout, n_bins=5)
        plt.figure(figsize=(8, 6))
        plt.plot(prob_pred, prob_true, marker='o', label='Calibración Holdout')
        plt.plot([0, 1], [0, 1], linestyle='--', label='Perfectamente Calibrado')
        plt.title('Curva de Calibración de Probabilidad (Holdout)')
        plt.xlabel('Probabilidad Media Predicha')
        plt.ylabel('Proporción de Positivos Reales')
        plt.legend()
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "calibration_curve.png"))
        plt.close('all')
    except Exception as e:
        pass

    # D. Precision-Recall
    try:
        precision, recall, _ = precision_recall_curve(y_holdout, probs_holdout)
        ap = average_precision_score(y_holdout, probs_holdout)
        plt.figure(figsize=(8, 6))
        plt.step(recall, precision, where='post', label=f'PR Holdout (AP = {ap:.2f})')
        plt.title('Curva Precision-Recall (Holdout)')
        plt.xlabel('Recall')
        plt.ylabel('Precision')
        plt.legend()
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "precision_recall_curve.png"))
        plt.close('all')
    except Exception as e:
        pass

    # E. Pareto Frontier (Coverage vs Expectancy)
    try:
        trial_points = []
        for t in study.trials:
            if t.state == optuna.trial.TrialState.COMPLETE:
                cov = t.user_attrs.get("coverage", 0.0) * 100.0
                exp = t.user_attrs.get("global_expectancy", 0.0)
                trial_points.append((cov, exp))
        
        trial_points = np.array(trial_points)
        if len(trial_points) > 0:
            pareto_front = []
            for i in range(len(trial_points)):
                c_i, e_i = trial_points[i]
                dominated = False
                for j in range(len(trial_points)):
                    c_j, e_j = trial_points[j]
                    if (c_j > c_i and e_j >= e_i) or (c_j >= c_i and e_j > e_i):
                        dominated = True
                        break
                if not dominated:
                    pareto_front.append(trial_points[i])
            
            pareto_front = sorted(pareto_front, key=lambda x: x[0])
            pareto_front = np.array(pareto_front)
            
            plt.figure(figsize=(10, 6))
            plt.scatter(trial_points[:, 0], trial_points[:, 1], color='lightgray', alpha=0.7, label='Trials (Todos)')
            plt.plot(pareto_front[:, 0], pareto_front[:, 1], color='red', marker='o', linewidth=2.5, label='Frontera de Pareto')
            plt.title('Frontera de Pareto: Cobertura vs Expectativa de Retorno')
            plt.xlabel('Cobertura del Set de Validación (%)')
            plt.ylabel('Expectancy por Trade (%)')
            plt.legend()
            plt.grid(True, linestyle='--', alpha=0.5)
            plt.tight_layout()
            plt.savefig(os.path.join(artifacts_dir, "pareto_frontier.png"))
            plt.close('all')
            print("Gráfico de Frontera de Pareto guardado.")
    except Exception as e:
        print(f"Error generando Pareto Frontier: {e}")

    # F. Probability Distribution Plot
    try:
        plt.figure(figsize=(10, 6))
        plt.hist(probs_holdout, bins=15, edgecolor='black', color='skyblue', alpha=0.8, density=True)
        plt.axvline(best_prob, color='red', linestyle='--', linewidth=2.5, label=f'Threshold Óptimo ({best_prob:.2f})')
        plt.title(f'Distribución de Probabilidad Predicha (Holdout) - Entropía: {pred_entropy:.4f}')
        plt.xlabel('Probabilidad Predicha')
        plt.ylabel('Densidad')
        plt.legend()
        plt.grid(True, linestyle='--', alpha=0.5)
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "probability_distribution.png"))
        plt.close('all')
        print("Gráfico de distribución de probabilidad guardado.")
    except Exception as e:
        print(f"Error generando distribución de probabilidad: {e}")

    # 8. SHAP Rank Stability (Spearman Rank Correlation)
    spearman_corr = 0.0
    try:
        explainer = shap.TreeExplainer(model)
        shap_values = explainer.shap_values(X_holdout)
        
        plt.figure(figsize=(8, 6))
        shap.dependence_plot("organicGrowth", shap_values, X_holdout, show=False)
        plt.title("SHAP Dependence (Holdout): organicGrowth")
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "shap_dependence_plot.png"))
        plt.close('all')
        
        plt.figure(figsize=(10, 6))
        shap.summary_plot(shap_values, X_holdout, show=False)
        plt.title("SHAP Summary Plot (Holdout)")
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "shap_summary_plot.png"))
        plt.close('all')

        # SHAP Spearman Rank
        prior_explainer = shap.TreeExplainer(prior_model)
        prior_shap_val = prior_explainer.shap_values(X_holdout)
        
        prior_imp = np.abs(prior_shap_val).mean(axis=0)
        current_imp = np.abs(shap_values).mean(axis=0)
        
        prior_ranks = pd.Series(prior_imp, index=feature_cols).rank(ascending=False)
        current_ranks = pd.Series(current_imp, index=feature_cols).rank(ascending=False)
        
        df_ranks = pd.DataFrame({'prior': prior_ranks, 'current': current_ranks})
        spearman_corr = df_ranks['prior'].corr(df_ranks['current'], method='spearman')
        print(f"SHAP Rank Stability (Spearman Correlation): {spearman_corr:.4f}")
    except Exception as e:
        print(f"Error en SHAP o Spearman Correlation: {e}")

    # 9. Drift Analysis (PSI)
    # Temporal drift: 4 equal chronological blocks
    n_samples = len(df)
    chunk_size = n_samples // 4
    blocks = [
        df.iloc[0:chunk_size],
        df.iloc[chunk_size:2*chunk_size],
        df.iloc[2*chunk_size:3*chunk_size],
        df.iloc[3*chunk_size:]
    ]

    features_to_check = feature_cols + ['age_ms', 'liquidity']
    psi_results = {}
    
    # Calculate general PSI (first half vs second half)
    half = len(df) // 2
    d1 = df.iloc[0:half]
    d2 = df.iloc[half:]
    for f in features_to_check:
        arr1 = d1[f].values if f in d1 else np.array([])
        arr2 = d2[f].values if f in d2 else np.array([])
        if len(arr1) > 0 and len(arr2) > 0:
            psi_results[f] = calculate_psi(arr1, arr2)
            
    sorted_psi = sorted(psi_results.items(), key=lambda x: x[1], reverse=True)
    max_psi = sorted_psi[0][1] if sorted_psi else 0.0

    # Calculate temporal PSI (consecutive and cumulative)
    temporal_psi = {}
    for f in features_to_check:
        t_psi_1_2 = calculate_psi(blocks[0][f].values, blocks[1][f].values) if f in df else 0.0
        t_psi_2_3 = calculate_psi(blocks[1][f].values, blocks[2][f].values) if f in df else 0.0
        t_psi_3_4 = calculate_psi(blocks[2][f].values, blocks[3][f].values) if f in df else 0.0
        t_psi_1_4 = calculate_psi(blocks[0][f].values, blocks[3][f].values) if f in df else 0.0
        temporal_psi[f] = {
            '1->2': t_psi_1_2,
            '2->3': t_psi_2_3,
            '3->4': t_psi_3_4,
            '1->4': t_psi_1_4
        }

    # Calculate normalized MSI (Model Stability Index)
    psi_score = np.clip(1.0 - max_psi / 0.50, 0.0, 1.0)
    ece_score = np.clip(1.0 - holdout_ece / 0.10, 0.0, 1.0)
    brier_score = np.clip(1.0 - holdout_brier / 0.10, 0.0, 1.0)
    msi = 0.40 * psi_score + 0.30 * ece_score + 0.30 * brier_score
    msi_pct = msi * 100.0

    # 10. Decile Calibration Error on Holdout
    holdout_df = pd.DataFrame({
        'prob': probs_holdout,
        'y': y_holdout,
        'roi': holdout_roi
    })
    holdout_df = holdout_df.sort_values(by='prob', ascending=False).reset_index(drop=True)
    n_holdout = len(holdout_df)
    decile_size = max(1, n_holdout // 10)
    
    decile_rows = []
    for i in range(10):
        start_idx = i * decile_size
        end_idx = (i + 1) * decile_size if i < 9 else n_holdout
        chunk = holdout_df.iloc[start_idx:end_idx]
        n_trades = len(chunk)
        if n_trades == 0:
            continue
        mean_prob = chunk['prob'].mean()
        real_wr = chunk['y'].mean()
        mean_r = chunk['roi'].mean()
        med_r = chunk['roi'].median()
        cal_err = abs(mean_prob - real_wr)
        decile_rows.append({
            'decile': f"{(9-i)*10}-{(10-i)*10}",
            'trades': n_trades,
            'mean_prob': mean_prob,
            'real_wr': real_wr,
            'cal_err': cal_err,
            'mean_roi': mean_r,
            'median_roi': med_r
        })

    # Define features classifications
    v2_feature_names = [
        'velocity_30s_pct', 'velocity_50swaps_pct', 'acceleration_30s_pct',
        'sell_acceleration_30s', 'median_holder_survival_days', 'hhi_holdings',
        'shannon_entropy', 'ofi_30s_pct', 'ofi_100swaps_pct',
        'avg_holder_bayesian_score', 'smart_money_ratio'
    ]
    v1_feature_names = [
        'momentumScore', 'qualityScore', 'sustainabilityScore', 
        'retention', 'sellPressure', 'churn', 
        'organicGrowth', 'devScore', 'smartMoneyCount'
    ]
    gate_feature_names = ['age_ms', 'liquidity']

    # 11. Write final summary report
    report_file_path = os.path.join(artifacts_dir, f"report_{experiment_id}.txt")
    with open(report_file_path, "w") as rf:
        rf.write("=======================================================\n")
        rf.write("         REPORTE DE ESTABILIDAD Y DERIVA DEL MODELO     \n")
        rf.write("=======================================================\n")
        rf.write(f"ID del Experimento     : {experiment_id}\n")
        rf.write(f"Fecha de Ejecución     : {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n")
        rf.write(f"Muestras de Snapshots  : Train={len(df_train)} | Val={len(df_val)} | Holdout={len(df_holdout)}\n")
        rf.write(f"Esquema de Validación  : 60/20/20 Chronological Split & Holdout\n")
        rf.write(f"Modelo Clasificador    : XGBoost v3 (Target: Executable NET ROI)\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"MEJORES PARÁMETROS ENCONTRADOS (Optuna en Validation):\n")
        rf.write(f"  - Edad del Token     : {best_age:.0f} segundos\n")
        rf.write(f"  - Liquidez Mínima    : {best_liq:.2f} SOL\n")
        rf.write(f"  - Momentum Mínimo    : {best_mom:.2f}\n")
        rf.write(f"  - Threshold Prob HC  : {best_prob:.2f}\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"ESTADO DE ESTABILIDAD DEL MODELO:\n")
        rf.write(f"  - Model Stability Index (MSI): {msi_pct:.2f}% (Brier={holdout_brier:.4f}, ECE={holdout_ece:.4f}, Max PSI={max_psi:.4f})\n")
        rf.write(f"  - SHAP Rank Correlation (Spearman): {spearman_corr:.4f}\n")
        rf.write(f"  - Prediction PSI (prob output drift): {prediction_psi:.4f}\n")
        rf.write(f"  - Accepted Trade PSI (opportunity drift): {accepted_trade_psi:.4f}\n")
        rf.write(f"  - Model Half-Life (EV decay horizon)  : {half_life_val}\n")
        rf.write(f"  - Probabilities Entropy (10 bins)   : {pred_entropy:.4f}\n")
        rf.write(f"  - DECISIÓN DE PROMOVER MODELO : {decision_status}\n")
        if rejected:
            rf.write(f"Razones de Rechazo:\n")
            for r in rejection_reasons:
                rf.write(f"  - {r}\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"MÉTRICAS EN SET DE VALIDACIÓN (Optuna):\n")
        rf.write(f"  - Operaciones        : {val_num_trades}\n")
        rf.write(f"  - Win Rate (>=20%)   : {val_wr*100:.2f}%\n")
        rf.write(f"  - Expectancy/trade   : {val_expectancy:.2f}%\n")
        rf.write(f"  - Profit Factor      : {val_pf:.2f}\n")
        rf.write(f"  - Drawdown           : {val_dd:.2f}%\n")
        rf.write(f"  - ECE                : {val_ece:.4f}\n")
        rf.write(f"  - Brier Score        : {val_brier:.4f}\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"MÉTRICAS EN SET DE HOLDOUT (Out-of-Sample):\n")
        rf.write(f"  - Operaciones        : {holdout_num_trades}\n")
        rf.write(f"  - Win Rate (>=20%)   : {holdout_wr*100:.2f}%\n")
        rf.write(f"  - Expectancy/trade   : {holdout_expectancy:.2f}%\n")
        rf.write(f"  - Profit Factor      : {holdout_pf:.2f}\n")
        rf.write(f"  - Drawdown           : {holdout_dd:.2f}%\n")
        rf.write(f"  - ECE                : {holdout_ece:.4f}\n")
        rf.write(f"  - Brier Score        : {holdout_brier:.4f}\n")
        rf.write(f"  - Mediana Max Streak : {median_streak:.0f} consecutivas\n")
        rf.write(f"  - P95 Max Streak     : {p95_streak:.0f} consecutivas\n")
        rf.write(f"  - Bootstrap return CI: [{p5_return:.2f}%, {p95_return:.2f}%]\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"CALIBRACIÓN POR DECILES EN HOLDOUT:\n")
        rf.write(f"  Decil | Trades | Pred Prob | Real WR | Calib Err | Mean ROI | Med ROI\n")
        for dr in decile_rows:
            rf.write(f"  {dr['decile']:<5} | {dr['trades']:<6} | {dr['mean_prob']*100:9.2f}% | {dr['real_wr']*100:7.2f}% | {dr['cal_err']*100:9.2f}% | {dr['mean_roi']:8.2f}% | {dr['median_roi']:7.2f}%\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"TABLA DE DATA DRIFT PSI (Momentum V2, V1 y Gates):\n")
        rf.write(f"  Feature | PSI General | PSI 1->2 | PSI 2->3 | PSI 3->4 | PSI 1->4 | Status\n")
        
        # Write tables by group
        all_features_grouped = [
            ("MOMENTUM V2", v2_feature_names),
            ("V1 ORIGINAL", v1_feature_names),
            ("GATES", gate_feature_names)
        ]
        for group_name, f_list in all_features_grouped:
            rf.write(f"  --- GRUPO: {group_name} ---\n")
            for f in f_list:
                gen_psi = psi_results.get(f, 0.0)
                t_psi = temporal_psi.get(f, {'1->2': 0.0, '2->3': 0.0, '3->4': 0.0, '1->4': 0.0})
                
                status_char = "🟢"
                if gen_psi >= 0.50:
                    status_char = "🔴"
                elif gen_psi >= 0.20:
                    status_char = "🟠"
                elif gen_psi >= 0.10:
                    status_char = "🟡"
                
                rf.write(f"  {f:<30} | {gen_psi:11.4f} | {t_psi['1->2']:8.4f} | {t_psi['2->3']:8.4f} | {t_psi['3->4']:8.4f} | {t_psi['1->4']:8.4f} | {status_char}\n")
        rf.write("=======================================================\n")
        
    print(f"\nReporte final de robustez escrito en: {report_file_path}")

if __name__ == "__main__":
    run_optimization()
