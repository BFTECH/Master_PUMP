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
    
    print("Conectando a MongoDB...")
    client = pymongo.MongoClient("mongodb://127.0.0.1:27017/")
    db = client["master_pump"]
    
    print("Recuperando colecciones...")
    snapshots_cursor = db.featuresnapshots.find({})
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
    df["net_roi"] = df["roi24h"] - df["slippage"] - 1.0 # 1.0% Fixed commission (gas/tips/fees)
    
    feature_cols = [
        'momentumScore', 'qualityScore', 'sustainabilityScore', 
        'retention', 'sellPressure', 'churn', 
        'organicGrowth', 'devScore', 'smartMoneyCount',
        'velocity_30s_pct', 'velocity_50swaps_pct', 'acceleration_30s_pct',
        'sell_acceleration_30s', 'ewma_10', 'ewma_30', 'ewma_60', 'ewma_120',
        'shannon_entropy', 'hhi_holdings', 'ofi_30s_pct', 'ofi_100swaps_pct',
        'avg_holder_bayesian_score', 'median_holder_survival_days', 'smart_money_ratio'
    ]
    
    # Clean features
    for col in feature_cols:
        df[col] = pd.to_numeric(df[col], errors='coerce').fillna(0.0)
        
    X = df[feature_cols]
    y = (df['net_roi'] >= 20.0).astype(int) # Win defined on NET ROI
    
    artifacts_dir = "/root/.gemini/antigravity-ide/brain/d88c6b2e-cde9-4bdd-8815-71b34771758d"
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
    
    # Train model once on Train Set
    model = xgb.XGBClassifier(
        n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, eval_metric="logloss", n_jobs=1
    )
    model.fit(X_train, y_train)
    
    # Predict probabilities for Validation and Holdout Sets
    probs_val = model.predict_proba(X_val)[:, 1]
    probs_holdout = model.predict_proba(X_holdout)[:, 1]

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
        # SE = std / sqrt(N)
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

    study = optuna.create_study(direction="maximize")
    study.optimize(objective, n_trials=100)
    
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
    
    print("\n=======================================================")
    print("                EVALUACIÓN EN HOLDOUT (OUT-OF-SAMPLE)   ")
    print("=======================================================")
    print(f"  - Operaciones Holdout: {holdout_num_trades}")
    print(f"  - Win Rate Holdout   : {holdout_wr*100:.2f}%")
    print(f"  - Expectancy Holdout : {holdout_expectancy:.2f}%")
    print(f"  - Profit Factor      : {holdout_pf:.2f}")
    print(f"  - Drawdown Holdout   : {holdout_dd:.2f}%")
    print(f"  - ECE Holdout        : {holdout_ece:.4f}")
    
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

    # 7. Charting: Equity Curve & Moonshot Recall Curve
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
        plt.close()
        print("Equity Curve guardada en los artefactos.")
    except Exception as e:
        print(f"Error graficando Equity Curve: {e}")

    # B. Moonshot Recall Curve Plot
    # Sweep min_prob_threshold from 0.05 to 0.95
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
        plt.close()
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
        plt.close()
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
        plt.close()
    except Exception as e:
        pass

    # 8. SHAP
    try:
        explainer = shap.TreeExplainer(model)
        shap_values = explainer.shap_values(X_holdout)
        
        plt.figure(figsize=(8, 6))
        shap.dependence_plot("organicGrowth", shap_values, X_holdout, show=False)
        plt.title("SHAP Dependence (Holdout): organicGrowth")
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "shap_dependence_plot.png"))
        plt.close()
        
        plt.figure(figsize=(10, 6))
        shap.summary_plot(shap_values, X_holdout, show=False)
        plt.title("SHAP Summary Plot (Holdout)")
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "shap_summary_plot.png"))
        plt.close()
    except Exception as e:
        pass

    # 9. Drift Analysis (PSI)
    half = len(df) // 2
    d1 = df.iloc[0:half]
    d2 = df.iloc[half:]
    
    def calculate_psi(arr1, arr2, num_bins=10):
        percentiles = np.linspace(0, 100, num_bins + 1)
        bins = np.percentile(np.concatenate([arr1, arr2]), percentiles)
        bins = np.unique(bins)
        if len(bins) < 2:
            return 0.0
        cnt1, _ = np.histogram(arr1, bins=bins)
        cnt2, _ = np.histogram(arr2, bins=bins)
        p1 = cnt1 / len(arr1)
        p2 = cnt2 / len(arr2)
        p1 = np.where(p1 == 0, 0.0001, p1)
        p2 = np.where(p2 == 0, 0.0001, p2)
        return np.sum((p1 - p2) * np.log(p1 / p2))

    features_to_check = feature_cols + ['age_ms', 'liquidity']
    psi_results = {}
    for f in features_to_check:
        arr1 = d1[f].values if f in d1 else np.array([])
        arr2 = d2[f].values if f in d2 else np.array([])
        if len(arr1) > 0 and len(arr2) > 0:
            psi_results[f] = calculate_psi(arr1, arr2)
            
    sorted_psi = sorted(psi_results.items(), key=lambda x: x[1], reverse=True)
    top_5_drift = sorted_psi[:5]
    max_psi = sorted_psi[0][1] if sorted_psi else 0.0
    
    # 10. Write final summary report
    report_file_path = os.path.join(artifacts_dir, f"report_{experiment_id}.txt")
    with open(report_file_path, "w") as rf:
        rf.write("=======================================================\n")
        rf.write("         REPORTE DE EXPERIMENTO CUANTITATIVO V5         \n")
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
        rf.write(f"DECISIÓN DE PROMOVER MODELO : {decision_status}\n")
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
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"MÉTRICAS EN SET DE HOLDOUT (Out-of-Sample):\n")
        rf.write(f"  - Operaciones        : {holdout_num_trades}\n")
        rf.write(f"  - Win Rate (>=20%)   : {holdout_wr*100:.2f}%\n")
        rf.write(f"  - Expectancy/trade   : {holdout_expectancy:.2f}%\n")
        rf.write(f"  - Profit Factor      : {holdout_pf:.2f}\n")
        rf.write(f"  - Drawdown           : {holdout_dd:.2f}%\n")
        rf.write(f"  - ECE                : {holdout_ece:.4f}\n")
        rf.write(f"  - Mediana Max Streak : {median_streak:.0f} consecutivas\n")
        rf.write(f"  - P95 Max Streak     : {p95_streak:.0f} consecutivas\n")
        rf.write(f"  - Bootstrap return CI: [{p5_return:.2f}%, {p95_return:.2f}%]\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"ANÁLISIS DE DATA DRIFT (Top 5 features):\n")
        rf.write(f"  - Máximo PSI         : {max_psi:.4f}\n")
        for feat, val in top_5_drift:
            rf.write(f"    * {feat}: {val:.4f}\n")
        rf.write("=======================================================\n")
        
    print(f"\nReporte final de robustez escrito en: {report_file_path}")

if __name__ == "__main__":
    run_optimization()
