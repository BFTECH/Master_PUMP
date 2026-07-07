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
from sklearn.isotonic import IsotonicRegression

# Prevent optuna logs from spamming stdout
optuna.logging.set_verbosity(optuna.logging.WARNING)

# Constantes de configuración de restricciones cuantitativas
MIN_COVERAGE = 0.10
MIN_PROFIT_FACTOR = 1.3
MAX_DRAWDOWN = 35.0
MIN_WINS = 5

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
    print(f"=======================================================")
    print(f"          INICIANDO EXPERIMENTO: {experiment_id}        ")
    print(f"=======================================================")

    print("Conectando a MongoDB...")
    mongo_uri = os.environ.get("MONGO_URI", "mongodb://127.0.0.1:27017/master_pump")
    client = pymongo.MongoClient(mongo_uri)
    db = client["master_pump"]

    # 1. Fetch snapshots and traces
    print("Recuperando colecciones...")
    snaps = list(db["featuresnapshots"].find({"roi24h": {"$ne": None}}))
    mints = [s.get("mint") for s in snaps if s.get("mint")]
    traces = list(db["decisiontraces"].find({"token": {"$in": mints}}))
    
    if len(snaps) == 0:
        print("❌ Error: No se encontraron featuresnapshots con roi24h en MongoDB.")
        return
        
    trace_dict = {t["token"]: t for t in traces if "token" in t}
    print(f"Snapshots recuperados: {len(snaps)} | Traces recuperadas: {len(traces)}")

    # 2. Merge dataset
    data = []
    for snap in snaps:
        mint = snap.get("mint")
        if not mint or mint not in trace_dict:
            continue
        trace = trace_dict[mint]
        features = snap.get("features", {})
        
        row = {
            "mint": mint,
            "timestamp": snap.get("timestamp"),
            "roi24h": snap.get("roi24h"),
            "age_ms": trace.get("tokenAgeAtDecisionMs", 0),
            "liquidity": trace.get("liquidityAtDecision", 0) / 150.0,
            "devTrustScore": features.get("devTrustScore", 0.5),
            "clusterTrustScore": features.get("clusterTrustScore", 0),
            "momentumScore": features.get("momentumScore", 0),
            "qualityScore": features.get("qualityScore", 0),
            "sustainabilityScore": features.get("sustainabilityScore", 0),
            "retention": features.get("retention", 0),
            "sellPressure": features.get("sellPressure", 0),
            "churn": features.get("churn", 0),
            "organicGrowth": features.get("organicGrowth", 0),
            "devScore": features.get("devScore", 0),
            "smartMoneyCount": features.get("smartMoneyCount", 0),
            # Momentum V2 features
            "velocity_30s_pct": features.get("velocity_30s_pct", 0.5),
            "velocity_50swaps_pct": features.get("velocity_50swaps_pct", 0.5),
            "acceleration_30s_pct": features.get("acceleration_30s_pct", 0.5),
            "sell_acceleration_30s": features.get("sell_acceleration_30s", 0.0),
            "ewma_10": features.get("ewma_10", 0.0),
            "ewma_30": features.get("ewma_30", 0.0),
            "ewma_60": features.get("ewma_60", 0.0),
            "ewma_120": features.get("ewma_120", 0.0),
            "shannon_entropy": features.get("shannon_entropy", 0.0),
            "hhi_holdings": features.get("hhi_holdings", 0.0),
            "ofi_30s_pct": features.get("ofi_30s_pct", 0.5),
            "ofi_100swaps_pct": features.get("ofi_100swaps_pct", 0.5),
            "avg_holder_bayesian_score": features.get("avg_holder_bayesian_score", 0.0),
            "median_holder_survival_days": features.get("median_holder_survival_days", 0.0),
            "smart_money_ratio": features.get("smart_money_ratio", 0.0),
        }
        data.append(row)

    df = pd.DataFrame(data)
    if len(df) == 0:
        print("❌ Error: Cero registros coincidentes tras merge de colecciones.")
        return
        
    print(f"Registros coincidentes (Merge): {len(df)}")
    
    # Sort chronologically
    df = df.sort_values(by="timestamp").reset_index(drop=True)
    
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
    y = (df['roi24h'] >= 20.0).astype(int) # Target variable
    
    artifacts_dir = "/root/.gemini/antigravity-ide/brain/d88c6b2e-cde9-4bdd-8815-71b34771758d"
    os.makedirs(artifacts_dir, exist_ok=True)

    # 3. Time Series Walk-Forward validation setup (5 folds)
    n_folds = 5
    total_len = len(df)
    step = int(total_len / (n_folds + 1))
    
    folds = []
    for i in range(n_folds):
        train_end = step * (i + 1)
        test_end = train_end + step
        if test_end > total_len or i == n_folds - 1:
            test_end = total_len
        folds.append((train_end, test_end))

    print(f"Configurados {n_folds} pliegues temporales para validación Walk-Forward.")

    # 4. Optuna Study
    print("\nIniciando optimización de Optuna...")
    
    def objective(trial):
        # Parameters to search
        min_age_seconds = trial.suggest_int("min_age_seconds", 30, 180)
        min_liquidity_sol = trial.suggest_float("min_liquidity_sol", 1.0, 5.0)
        min_momentum = trial.suggest_float("min_momentum", 0.15, 0.45)
        min_prob_threshold = trial.suggest_float("min_prob_threshold", 0.10, 0.70)
        
        fold_expectancies = []
        all_alerted_rois = []
        
        for train_end, test_end in folds:
            X_train, X_test = X.iloc[0:train_end], X.iloc[train_end:test_end]
            y_train, y_test = y.iloc[0:train_end], y.iloc[train_end:test_end]
            df_test = df.iloc[train_end:test_end]
            
            if len(X_train) < 30 or len(X_test) < 10:
                continue
                
            # Train model
            model = xgb.XGBClassifier(
                n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, eval_metric="logloss", n_jobs=1
            )
            model.fit(X_train, y_train)
            
            # Predict probabilities
            probs = model.predict_proba(X_test)[:, 1]
            
            # Filter matches using gates
            test_ages = df_test["age_ms"] / 1000.0 # to seconds
            test_liq = df_test["liquidity"]
            test_mom = df_test["momentumScore"]
            test_roi = df_test["roi24h"].values
            
            # Filter condition
            matches = (
                (test_ages >= min_age_seconds) & 
                (test_liq >= min_liquidity_sol) & 
                (test_mom >= min_momentum) & 
                (probs >= min_prob_threshold)
            )
            
            alerted_rois = test_roi[matches]
            all_alerted_rois.extend(alerted_rois)
            
            # Evaluate financial metrics for this fold
            if len(alerted_rois) > 0:
                w = alerted_rois[alerted_rois >= 20.0]
                l = alerted_rois[alerted_rois < 20.0]
                wr = len(w) / len(alerted_rois)
                lr = len(l) / len(alerted_rois)
                aw = np.mean(w) if len(w) > 0 else 0.0
                al = abs(np.mean(l)) if len(l) > 0 else 0.0
                expectancy = (wr * aw) - (lr * al)
                fold_expectancies.append(expectancy)
            else:
                fold_expectancies.append(0.0)
                
        all_alerted_rois = np.array(all_alerted_rois)
        total_trades = len(all_alerted_rois)
        
        if total_trades == 0:
            return -50.0
            
        # 1. Global Expectancy
        wins_global = all_alerted_rois[all_alerted_rois >= 20.0]
        losses_global = all_alerted_rois[all_alerted_rois < 20.0]
        total_wins = len(wins_global)
        
        global_wr = total_wins / total_trades
        global_lr = len(losses_global) / total_trades
        global_aw = np.mean(wins_global) if len(wins_global) > 0 else 0.0
        global_al = abs(np.mean(losses_global)) if len(losses_global) > 0 else 0.0
        global_expectancy = (global_wr * global_aw) - (global_lr * global_al)
        
        # 2. Temporal Stability (std of expectancies across folds)
        std_expectancy = np.std(fold_expectancies)
        stability_penalty = std_expectancy * 0.40
        
        # 3. Global Metrics for Constraints
        coverage = total_trades / total_len
        max_dd = calculate_portfolio_drawdown(all_alerted_rois)
        sum_wins = sum(wins_global)
        sum_losses = sum(losses_global)
        profit_factor = sum_wins / abs(sum_losses) if sum_losses != 0 else (sum_wins if sum_wins > 0 else 1.0)
        
        # 4. Quadratic Soft Penalties for Constraints
        penalty = 0.0
        if coverage < MIN_COVERAGE:
            penalty += ((MIN_COVERAGE - coverage) / MIN_COVERAGE) ** 2 * 50.0
        if total_wins < MIN_WINS:
            penalty += ((MIN_WINS - total_wins) / MIN_WINS) ** 2 * 25.0
        if max_dd > MAX_DRAWDOWN:
            penalty += ((max_dd - MAX_DRAWDOWN) / MAX_DRAWDOWN) ** 2 * 50.0
        if profit_factor < MIN_PROFIT_FACTOR:
            penalty += ((MIN_PROFIT_FACTOR - profit_factor) / MIN_PROFIT_FACTOR) ** 2 * 30.0
            
        final_score = global_expectancy - stability_penalty - penalty
        
        # Log trial attributes for diagnostics
        trial.set_user_attr("coverage", coverage)
        trial.set_user_attr("total_trades", total_trades)
        trial.set_user_attr("total_wins", total_wins)
        trial.set_user_attr("global_expectancy", global_expectancy)
        trial.set_user_attr("profit_factor", profit_factor)
        trial.set_user_attr("max_dd", max_dd)
        trial.set_user_attr("stability_std", std_expectancy)
        
        return final_score

    study = optuna.create_study(direction="maximize")
    study.optimize(objective, n_trials=100)
    
    best_params = study.best_params
    print(f"Optimizacion completada. Mejor combinacion de parametros:")
    for k, v in best_params.items():
        print(f"  - {k}: {v}")

    # 5. Walk-Forward Test execution with best parameters to compile stats
    print("\nEvaluando mejor configuracion sobre pliegues de prueba...")
    best_age = best_params["min_age_seconds"]
    best_liq = best_params["min_liquidity_sol"]
    best_mom = best_params["min_momentum"]
    best_prob = best_params["min_prob_threshold"]
    
    all_alerted_rois = []
    all_y_test = []
    all_pred_probs = []
    
    for train_end, test_end in folds:
        X_train, X_test = X.iloc[0:train_end], X.iloc[train_end:test_end]
        y_train, y_test = y.iloc[0:train_end], y.iloc[train_end:test_end]
        df_test = df.iloc[train_end:test_end]
        
        if len(X_train) < 30 or len(X_test) < 10:
            continue
            
        model = xgb.XGBClassifier(
            n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, eval_metric="logloss", n_jobs=1
        )
        model.fit(X_train, y_train)
        probs = model.predict_proba(X_test)[:, 1]
        
        test_ages = df_test["age_ms"] / 1000.0
        test_liq = df_test["liquidity"]
        test_mom = df_test["momentumScore"]
        test_roi = df_test["roi24h"].values
        
        matches = (
            (test_ages >= best_age) & 
            (test_liq >= best_liq) & 
            (test_mom >= best_mom) & 
            (probs >= best_prob)
        )
        
        all_alerted_rois.extend(test_roi[matches])
        all_y_test.extend(y_test)
        all_pred_probs.extend(probs)
        
    all_alerted_rois = np.array(all_alerted_rois)
    all_y_test = np.array(all_y_test)
    all_pred_probs = np.array(all_pred_probs)

    # 6. Financial Metrics Calculation
    num_trades = len(all_alerted_rois)
    if num_trades > 0:
        wins = all_alerted_rois[all_alerted_rois >= 20.0]
        losses = all_alerted_rois[all_alerted_rois < 20.0]
        
        win_rate = len(wins) / num_trades
        loss_rate = len(losses) / num_trades
        avg_win = np.mean(wins) if len(wins) > 0 else 0.0
        avg_loss = abs(np.mean(losses)) if len(losses) > 0 else 0.0
        
        expectancy = (win_rate * avg_win) - (loss_rate * avg_loss)
        profit_factor = sum(wins) / abs(sum(losses)) if sum(losses) != 0 else (sum(wins) if sum(wins) > 0 else 1.0)
        
        std_val = np.std(all_alerted_rois)
        sharpe = np.mean(all_alerted_rois) / std_val if std_val > 0 else 0.0
        max_dd = calculate_portfolio_drawdown(all_alerted_rois)
        
        # Extended percentiles
        p25_roi = np.percentile(all_alerted_rois, 25)
        median_roi = np.median(all_alerted_rois)
        p75_roi = np.percentile(all_alerted_rois, 75)
        p90_roi = np.percentile(all_alerted_rois, 90)
        p95_roi = np.percentile(all_alerted_rois, 95)
        p99_roi = np.percentile(all_alerted_rois, 99)
        
        # Winners-only percentiles
        median_win = np.median(wins) if len(wins) > 0 else 0.0
        p75_win = np.percentile(wins, 75) if len(wins) > 0 else 0.0
        p90_win = np.percentile(wins, 90) if len(wins) > 0 else 0.0
        
        # Concentration metrics
        positives = all_alerted_rois[all_alerted_rois > 0]
        if len(positives) > 0:
            positives = np.sort(positives)[::-1]
            sum_pos = np.sum(positives)
            top1_share = np.sum(positives[:max(1, int(len(positives) * 0.01))]) / sum_pos * 100.0
            top5_share = np.sum(positives[:max(1, int(len(positives) * 0.05))]) / sum_pos * 100.0
            top10_share = np.sum(positives[:max(1, int(len(positives) * 0.10))]) / sum_pos * 100.0
        else:
            top1_share = top5_share = top10_share = 0.0
            
        # Expected Shortfall (CVaR)
        sorted_rois = np.sort(all_alerted_rois)
        cvar95 = np.mean(sorted_rois[:max(1, int(len(sorted_rois) * 0.05))])
        cvar99 = np.mean(sorted_rois[:max(1, int(len(sorted_rois) * 0.01))])
    else:
        win_rate = 0.0
        avg_win = 0.0
        avg_loss = 0.0
        expectancy = 0.0
        profit_factor = 1.0
        sharpe = 0.0
        max_dd = 0.0
        p25_roi = median_roi = p75_roi = p90_roi = p95_roi = p99_roi = 0.0
        median_win = p75_win = p90_win = 0.0
        top1_share = top5_share = top10_share = 0.0
        cvar95 = cvar99 = 0.0

    print(f"\nResultados Financieros Finales (Walk-Forward):")
    print(f"  - Numero de Operaciones Emitidas: {num_trades}")
    print(f"  - Win Rate: {win_rate*100:.2f}%")
    print(f"  - Avg Win ROI: {avg_win:.2f}%")
    print(f"  - Avg Loss ROI: -{avg_loss:.2f}%")
    print(f"  - Expectancy por trade: {expectancy:.2f}%")
    print(f"  - Profit Factor: {profit_factor:.2f}")
    print(f"  - Sharpe Simple: {sharpe:.2f}")
    print(f"  - Synthetic Fixed Risk Drawdown: {max_dd:.2f}%")
    print(f"  - Robustness Percentiles: P25={p25_roi:.1f}% | Median={median_roi:.1f}% | P75={p75_roi:.1f}% | P90={p90_roi:.1f}% | P95={p95_roi:.1f}% | P99={p99_roi:.1f}%")
    print(f"  - Winners Percentiles: Median Win={median_win:.1f}% | P75 Win={p75_win:.1f}% | P90 Win={p90_win:.1f}%")
    print(f"  - Return Concentration Share: Top 1%={top1_share:.1f}% | Top 5%={top5_share:.1f}% | Top 10%={top10_share:.1f}%")
    print(f"  - Tail Risk (Expected Shortfall): CVaR95={cvar95:.2f}% | CVaR99={cvar99:.2f}%")

    # 7. Probability Calibration Curve & Brier Score
    brier = brier_score_loss(all_y_test, all_pred_probs)
    ece = calculate_ece(all_y_test, all_pred_probs)
    print(f"\nMétricas de Calibración Probabilística:")
    print(f"  - Brier Score: {brier:.4f}")
    print(f"  - Expected Calibration Error (ECE): {ece:.4f}")
    
    # Generate Calibration Curve Plot
    try:
        prob_true, prob_pred = calibration_curve(all_y_test, all_pred_probs, n_bins=5)
        plt.figure(figsize=(8, 6))
        plt.plot(prob_pred, prob_true, marker='o', label='Calibración XGBoost')
        plt.plot([0, 1], [0, 1], linestyle='--', label='Perfectamente Calibrado')
        plt.title('Curva de Calibración de Probabilidad')
        plt.xlabel('Probabilidad Media Predicha')
        plt.ylabel('Proporción de Positivos Reales')
        plt.legend()
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "calibration_curve.png"))
        plt.close()
        print("Curva de calibración guardada con éxito.")
    except Exception as e:
        print(f"Error generando gráfico de calibración: {e}")

    # 8. Precision-Recall Curve Plot
    try:
        precision, recall, _ = precision_recall_curve(all_y_test, all_pred_probs)
        ap = average_precision_score(all_y_test, all_pred_probs)
        plt.figure(figsize=(8, 6))
        plt.step(recall, precision, where='post', label=f'Precision-Recall (AP = {ap:.2f})')
        plt.title('Curva Precision-Recall (Desbalance de Clases)')
        plt.xlabel('Recall')
        plt.ylabel('Precision')
        plt.ylim([0.0, 1.05])
        plt.xlim([0.0, 1.0])
        plt.legend()
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "precision_recall_curve.png"))
        plt.close()
        print("Curva Precision-Recall guardada con éxito.")
    except Exception as e:
        print(f"Error generando curva PR: {e}")

    # 9. SHAP Dependence Plot & SHAP Interactions
    print("\nGenerando explicabilidad SHAP...")
    try:
        final_model = xgb.XGBClassifier(n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, n_jobs=1)
        final_model.fit(X, y)
        explainer = shap.TreeExplainer(final_model)
        shap_values = explainer.shap_values(X)
        
        # Save dependence plot for organicGrowth
        plt.figure(figsize=(8, 6))
        shap.dependence_plot("organicGrowth", shap_values, X, show=False)
        plt.title("SHAP Dependence: organicGrowth")
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "shap_dependence_plot.png"))
        plt.close()
        
        # SHAP Summary Plot
        plt.figure(figsize=(10, 6))
        shap.summary_plot(shap_values, X, show=False)
        plt.title("SHAP Summary Plot")
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "shap_summary_plot.png"))
        plt.close()
        print("Gráficos de dependencia y resumen SHAP guardados con éxito.")
    except Exception as e:
        print(f"Error generando SHAP: {e}")

    # 10. Monte Carlo Simulations (Runs + Bootstrap)
    print("\nEjecutando simulaciones Monte Carlo...")
    if num_trades >= 5:
        # MC Runs (Loss streaks)
        n_mc = 1000
        losing_streaks = []
        capital_runs = []
        for _ in range(n_mc):
            shuffled = np.random.permutation(all_alerted_rois)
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
        
        # Bootstrap confidence intervals
        bootstrap_returns = []
        for _ in range(n_mc):
            boot_sample = np.random.choice(all_alerted_rois, size=num_trades, replace=True)
            bootstrap_returns.append(np.sum(boot_sample))
            
        p5_return = np.percentile(bootstrap_returns, 5)
        p95_return = np.percentile(bootstrap_returns, 95)
        
        # Generate Monte Carlo Plot
        plt.figure(figsize=(10, 6))
        for run in capital_runs[:100]: # Plot 100 paths
            plt.plot(run, color='gray', alpha=0.1)
        mean_run = np.mean(capital_runs, axis=0)
        plt.plot(mean_run, color='blue', linewidth=2, label='Retorno Medio')
        plt.title('Simulación Monte Carlo de Curva de Capital (100 trayectorias)')
        plt.xlabel('Número de Operaciones')
        plt.ylabel('Retorno Acumulado (%)')
        plt.legend()
        plt.tight_layout()
        plt.savefig(os.path.join(artifacts_dir, "monte_carlo_simulation.png"))
        plt.close()
        
        print(f"  - Mediana de racha máxima de pérdidas (<20% ROI): {median_streak:.0f} consecutivas")
        print(f"  - P95 racha máxima de pérdidas: {p95_streak:.0f} consecutivas")
        print(f"  - Retorno Acumulado Bootstrap (Intervalo Confianza 90%): [{p5_return:.2f}%, {p95_return:.2f}%]")
    else:
        median_streak = 0
        p95_streak = 0
        p5_return = 0
        p95_return = 0
        print("Muestras insuficientes para simulación Monte Carlo.")

    # 11. Marginal Gate Analysis
    print("\nEjecutando Marginal Gate Analysis...")
    raw_count = len(df)
    
    # Define thresholds from production baseline
    base_age_sec = 180
    base_liq_sol = 5.0
    base_mom = 0.35
    base_smart_money = 1
    
    # Sequentially apply gates and measure statistics
    # 1. Start with raw
    df_g0 = df.copy()
    
    # 2. Gate Edad
    df_g1 = df_g0[df_g0["age_ms"] >= base_age_sec * 1000]
    g1_rejected = len(df_g0) - len(df_g1)
    g1_winners_rej = len(df_g0[(df_g0["roi24h"] >= 20.0) & (df_g0["age_ms"] < base_age_sec * 1000)])
    g1_ev_lost = df_g0[df_g0["age_ms"] < base_age_sec * 1000]["roi24h"].mean() if g1_rejected > 0 else 0
    g1_rugs_avoided = len(df_g0[(df_g0["roi24h"] <= -80.0) & (df_g0["age_ms"] < base_age_sec * 1000)])
    
    # 3. Gate Liquidez
    df_g2 = df_g1[df_g1["liquidity"] >= base_liq_sol]
    g2_rejected = len(df_g1) - len(df_g2)
    g2_winners_rej = len(df_g1[(df_g1["roi24h"] >= 20.0) & (df_g1["liquidity"] < base_liq_sol)])
    g2_ev_lost = df_g1[df_g1["liquidity"] < base_liq_sol]["roi24h"].mean() if g2_rejected > 0 else 0
    g2_rugs_avoided = len(df_g1[(df_g1["roi24h"] <= -80.0) & (df_g1["liquidity"] < base_liq_sol)])
    
    # 4. Gate Momentum
    df_g3 = df_g2[df_g2["momentumScore"] >= base_mom]
    g3_rejected = len(df_g2) - len(df_g3)
    g3_winners_rej = len(df_g2[(df_g2["roi24h"] >= 20.0) & (df_g2["momentumScore"] < base_mom)])
    g3_ev_lost = df_g2[df_g2["momentumScore"] < base_mom]["roi24h"].mean() if g3_rejected > 0 else 0
    g3_rugs_avoided = len(df_g2[(df_g2["roi24h"] <= -80.0) & (df_g2["momentumScore"] < base_mom)])
    
    # 5. Gate Smart Money
    df_g4 = df_g3[df_g3["smartMoneyCount"] >= base_smart_money]
    g4_rejected = len(df_g3) - len(df_g4)
    g4_winners_rej = len(df_g3[(df_g3["roi24h"] >= 20.0) & (df_g3["smartMoneyCount"] < base_smart_money)])
    g4_ev_lost = df_g3[df_g3["smartMoneyCount"] < base_smart_money]["roi24h"].mean() if g4_rejected > 0 else 0
    g4_rugs_avoided = len(df_g3[(df_g3["roi24h"] <= -80.0) & (df_g3["smartMoneyCount"] < base_smart_money)])

    print("Marginal Gate Analysis completado:")
    print("-----------------------------------------------------------------------------------------")
    print("  Gate            | Pasados | Rechazados | Ganadores Perdidos | EV Rechazado | Rugs Evitados")
    print("-----------------------------------------------------------------------------------------")
    print(f"  0. Raw (Total)  | {len(df_g0):<7} | {'0':<10} | {'0':<18} | {'0%':<12} | {'0':<12}")
    print(f"  1. Edad (180s)  | {len(df_g1):<7} | {g1_rejected:<10} | {g1_winners_rej:<18} | {g1_ev_lost:.2f}% | {g1_rugs_avoided:<12}")
    print(f"  2. Liq (5 SOL)  | {len(df_g2):<7} | {g2_rejected:<10} | {g2_winners_rej:<18} | {g2_ev_lost:.2f}% | {g2_rugs_avoided:<12}")
    print(f"  3. Momentum     | {len(df_g3):<7} | {g3_rejected:<10} | {g3_winners_rej:<18} | {g3_ev_lost:.2f}% | {g3_rugs_avoided:<12}")
    print(f"  4. Smart Money  | {len(df_g4):<7} | {g4_rejected:<10} | {g4_winners_rej:<18} | {g4_ev_lost:.2f}% | {g4_rugs_avoided:<12}")

    # 12. Drift Analysis (Population Stability Index)
    print("\nEjecutando análisis de deriva (Drift)...")
    # Split dataset in two chronologically (First 50% vs Last 50%)
    half = len(df) // 2
    d1 = df.iloc[0:half]
    d2 = df.iloc[half:]
    
    # Calculate PSI for organicGrowth
    def calculate_psi(arr1, arr2, num_bins=10):
        # Determine bins from merged dataset
        percentiles = np.linspace(0, 100, num_bins + 1)
        bins = np.percentile(np.concatenate([arr1, arr2]), percentiles)
        # Avoid duplicate bin boundaries
        bins = np.unique(bins)
        if len(bins) < 2:
            return 0.0
            
        cnt1, _ = np.histogram(arr1, bins=bins)
        cnt2, _ = np.histogram(arr2, bins=bins)
        
        # Convert to percentages
        p1 = cnt1 / len(arr1)
        p2 = cnt2 / len(arr2)
        
        # Handle zero divisions
        p1 = np.where(p1 == 0, 0.0001, p1)
        p2 = np.where(p2 == 0, 0.0001, p2)
        
        psi = np.sum((p1 - p2) * np.log(p1 / p2))
        return psi

    features_to_check = feature_cols + ['age_ms', 'liquidity']
    psi_results = {}
    for f in features_to_check:
        arr1 = d1[f].values if f in d1 else np.array([])
        arr2 = d2[f].values if f in d2 else np.array([])
        if len(arr1) > 0 and len(arr2) > 0:
            psi_results[f] = calculate_psi(arr1, arr2)
            
    # Sort and pick top 5
    sorted_psi = sorted(psi_results.items(), key=lambda x: x[1], reverse=True)
    top_5_drift = sorted_psi[:5]
    
    max_psi = sorted_psi[0][1] if sorted_psi else 0.0
    if max_psi < 0.20:
        drift_status = "VERDE (Operación normal)"
    elif max_psi < 0.30:
        drift_status = "VERDE-LOG (Registrar deriva)"
    elif max_psi < 0.50:
        drift_status = "AMARILLO (Alerta: Advertencia de recalibración)"
    elif max_psi < 0.70:
        drift_status = "NARANJA (Reducir tamaño de posición a la mitad)"
    else:
        drift_status = "ROJO (Modo sombra únicamente: shadow-only)"
        
    print(f"\nAnálisis de Deriva Poblacional (Data Drift):")
    print(f"  - Máximo PSI detectado: {max_psi:.4f} (Estado: {drift_status})")
    print(f"  - Top 5 Features con mayor Drift:")
    for feat, val in top_5_drift:
        print(f"    * {feat}: {val:.4f}")

    # 13. Auto-generate final summary report file
    report_file_path = os.path.join(artifacts_dir, f"report_{experiment_id}.txt")
    with open(report_file_path, "w") as rf:
        rf.write(f"=======================================================\n")
        rf.write(f"         REPORTE DE EXPERIMENTO CUANTITATIVO            \n")
        rf.write(f"=======================================================\n")
        rf.write(f"ID del Experimento     : {experiment_id}\n")
        rf.write(f"Fecha de Ejecución     : {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n")
        rf.write(f"Muestras Utilizadas    : {len(df)} decisiones\n")
        rf.write(f"Esquema de Validación  : Walk-Forward Validation (5 folds)\n")
        rf.write(f"Modelo Utilizado       : XGBoost v3\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"MEJORES PARÁMETROS ENCONTRADOS (Optuna):\n")
        rf.write(f"  - Edad del Token     : {best_age:.0f} segundos\n")
        rf.write(f"  - Liquidez del Token : {best_liq:.2f} SOL\n")
        rf.write(f"  - Momentum Mínimo    : {best_mom:.2f}\n")
        rf.write(f"  - Threshold Prob HC  : {best_prob:.2f}\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"MÉTRICAS FINANCIERAS (Walk-Forward):\n")
        rf.write(f"  - Operaciones        : {num_trades}\n")
        rf.write(f"  - Win Rate (>=20%)   : {win_rate*100:.2f}%\n")
        rf.write(f"  - Avg Win ROI        : {avg_win:.2f}%\n")
        rf.write(f"  - Avg Loss ROI       : -{avg_loss:.2f}%\n")
        rf.write(f"  - Expectancy/trade   : {expectancy:.2f}%\n")
        rf.write(f"  - Profit Factor      : {profit_factor:.2f}\n")
        rf.write(f"  - Sharpe Simple      : {sharpe:.2f}\n")
        rf.write(f"  - Synthetic Fixed Risk DD: {max_dd:.2f}%\n")
        rf.write(f"  - P25 ROI            : {p25_roi:.1f}%\n")
        rf.write(f"  - Median ROI         : {median_roi:.1f}%\n")
        rf.write(f"  - P75 ROI            : {p75_roi:.1f}%\n")
        rf.write(f"  - P90 ROI            : {p90_roi:.1f}%\n")
        rf.write(f"  - P95 ROI            : {p95_roi:.1f}%\n")
        rf.write(f"  - P99 ROI            : {p99_roi:.1f}%\n")
        rf.write(f"  - Median Win ROI     : {median_win:.1f}%\n")
        rf.write(f"  - P75 Win ROI        : {p75_win:.1f}%\n")
        rf.write(f"  - P90 Win ROI        : {p90_win:.1f}%\n")
        rf.write(f"  - Return Conc. (Top1/5/10): {top1_share:.1f}% / {top5_share:.1f}% / {top10_share:.1f}%\n")
        rf.write(f"  - Expected Shortfall (CVaR95/99): {cvar95:.2f}% / {cvar99:.2f}%\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"MÉTRICAS PROBABILÍSTICAS & SIMULACIÓN MC:\n")
        rf.write(f"  - Brier Score        : {brier:.4f}\n")
        rf.write(f"  - Expected Calib. Error (ECE): {ece:.4f}\n")
        rf.write(f"  - Mediana Max Streak : {median_streak:.0f} consecutivas\n")
        rf.write(f"  - P95 Max Streak     : {p95_streak:.0f} consecutivas\n")
        rf.write(f"  - Bootstrap return CI: [{p5_return:.2f}%, {p95_return:.2f}%]\n")
        rf.write(f"  - Máximo PSI Features: {max_psi:.4f} ({drift_status})\n")
        rf.write(f"=======================================================\n")
        
    print(f"\nReporte final del experimento escrito con éxito en: {report_file_path}")

    # 14. Pareto Frontier Calculation and Plotting
    completed_trials = [t for t in study.trials if t.state == optuna.trial.TrialState.COMPLETE]
    
    # Extraer métricas para análisis de Pareto
    trial_data = []
    for t in completed_trials:
        trial_data.append({
            "number": t.number,
            "expectancy": t.user_attrs.get("global_expectancy", 0.0),
            "drawdown": t.user_attrs.get("max_dd", 100.0),
            "coverage": t.user_attrs.get("coverage", 0.0),
            "trades": t.user_attrs.get("total_trades", 0),
            "wins": t.user_attrs.get("total_wins", 0),
            "pf": t.user_attrs.get("profit_factor", 1.0),
            "params": t.params
        })
    df_trials = pd.DataFrame(trial_data)
    
    if len(df_trials) > 0:
        # Identificar soluciones no dominadas (Pareto-eficientes)
        # Queremos Maximizar Expectancy y Cobertura, y Minimizar Drawdown.
        costs = df_trials[["expectancy", "coverage"]].copy()
        costs["negative_dd"] = -df_trials["drawdown"]
        
        is_efficient = np.ones(len(df_trials), dtype=bool)
        for i, row in enumerate(costs.values):
            if is_efficient[i]:
                is_efficient[is_efficient] = np.any(costs.values[is_efficient] >= row, axis=1)
                is_efficient[i] = True
        df_trials["pareto_efficient"] = is_efficient
        
        # Guardar gráfico de dispersión
        try:
            plt.figure(figsize=(10, 6))
            sc = plt.scatter(df_trials["drawdown"], df_trials["expectancy"], c=df_trials["coverage"]*100, cmap='viridis', alpha=0.6, label='Todos los Trials')
            efficient_pts = df_trials[df_trials["pareto_efficient"]]
            plt.scatter(efficient_pts["drawdown"], efficient_pts["expectancy"], color='red', edgecolor='black', s=80, marker='*', label='Frontera de Pareto')
            plt.colorbar(sc, label='Cobertura (%)')
            plt.title('Frontera Eficiente de Pareto: Expectancy vs Max Drawdown')
            plt.xlabel('Max Drawdown (%)')
            plt.ylabel('Expectancy por Trade (%)')
            plt.legend()
            plt.tight_layout()
            plt.savefig(os.path.join(artifacts_dir, "pareto_frontier.png"))
            plt.close()
            print("Gráfico de la frontera eficiente de Pareto guardado con éxito.")
        except Exception as e:
            print(f"Error generando gráfico de Pareto: {e}")
            
        print("\nSoluciones Eficientes (Frontera de Pareto):")
        efficient_pts = df_trials[df_trials["pareto_efficient"]]
        for _, t in efficient_pts.sort_values(by="expectancy", ascending=False).iterrows():
            print(f"  - Trial {int(t['number'])}: Exp={t['expectancy']:.2f}% | DD={t['drawdown']:.2f}% | Cobertura={t['coverage']*100:.1f}% | Trades={int(t['trades'])} | PF={t['pf']:.2f} | Params={t['params']}")

    # 15. Detalle de los mejores 10 trials ordenados por Expectancy
    print("\nDetalle de los mejores 10 trials ordenados por Expectancy:")
    valid_trials = [t for t in completed_trials if t.user_attrs.get("coverage", 0) >= MIN_COVERAGE and t.user_attrs.get("max_dd", 100) <= MAX_DRAWDOWN and t.user_attrs.get("profit_factor", 0) >= MIN_PROFIT_FACTOR]
    
    if not valid_trials:
        print("Ningún trial cumplió con todas las restricciones estrictas. Mostrando mejores por score de optimización:")
        valid_trials = sorted(completed_trials, key=lambda t: t.value, reverse=True)[:10]
    else:
        valid_trials = sorted(valid_trials, key=lambda t: t.user_attrs.get("global_expectancy", 0), reverse=True)[:10]
        
    for t in valid_trials:
        trades_val = t.user_attrs.get('total_trades', 0)
        wins_val = t.user_attrs.get('total_wins', 0)
        exp_val = t.user_attrs.get('global_expectancy', 0.0)
        pf_val = t.user_attrs.get('profit_factor', 1.0)
        dd_val = t.user_attrs.get('max_dd', 0.0)
        
        # fallback for None
        if trades_val is None: trades_val = 0
        if wins_val is None: wins_val = 0
        if exp_val is None: exp_val = 0.0
        if pf_val is None: pf_val = 1.0
        if dd_val is None: dd_val = 0.0
        
        val_score = t.value if t.value is not None else 0.0
        
        print(f"  - Trial {t.number}: Score={val_score:.2f} | Params={t.params} | Trades={trades_val} | Wins={wins_val} | Exp={exp_val:.2f}% | PF={pf_val:.2f} | DD={dd_val:.2f}%")

if __name__ == "__main__":
    run_optimization()
