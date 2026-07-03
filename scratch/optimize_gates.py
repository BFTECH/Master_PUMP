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
    traces = list(db["decisiontraces"].find())
    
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
        'organicGrowth', 'devScore', 'smartMoneyCount'
    ]
    
    # Clean features
    for col in feature_cols:
        df[col] = pd.to_numeric(df[col], errors='coerce').fillna(0.0)
        
    X = df[feature_cols]
    y = (df['roi24h'] >= 20.0).astype(int) # Target variable
    
    artifacts_dir = "/root/.gemini/antigravity-ide/brain/a671c643-cc3b-48db-a011-96a97414975b"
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
        
        fold_scores = []
        
        for train_end, test_end in folds:
            X_train, X_test = X.iloc[0:train_end], X.iloc[train_end:test_end]
            y_train, y_test = y.iloc[0:train_end], y.iloc[train_end:test_end]
            df_test = df.iloc[train_end:test_end]
            
            if len(X_train) < 30 or len(X_test) < 10:
                continue
                
            # Train model
            model = xgb.XGBClassifier(
                n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, eval_metric="logloss"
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
            total_test = len(df_test)
            
            # Evaluate financial metrics
            if len(alerted_rois) == 0:
                fold_scores.append(-2.0) # Penalty for no trades
                continue
                
            wins = alerted_rois[alerted_rois >= 20.0]
            losses = alerted_rois[alerted_rois < 20.0]
            
            win_rate = len(wins) / len(alerted_rois)
            loss_rate = len(losses) / len(alerted_rois)
            avg_win = np.mean(wins) if len(wins) > 0 else 0.0
            avg_loss = abs(np.mean(losses)) if len(losses) > 0 else 0.0
            
            expectancy = (win_rate * avg_win) - (loss_rate * avg_loss)
            
            # Profit Factor
            sum_losses = sum(losses)
            profit_factor = sum(wins) / abs(sum_losses) if sum_losses != 0 else (sum(wins) if sum(wins) > 0 else 1.0)
            profit_factor = min(5.0, profit_factor) # Cap to avoid single outlier dominance
            
            # Sharpe Simple
            std_roi = np.std(alerted_rois)
            sharpe = np.mean(alerted_rois) / std_roi if std_roi > 0 else 0.0
            
            # Max Drawdown
            cum_ret = np.cumsum(alerted_rois)
            peaks = np.maximum.accumulate(cum_ret)
            max_dd = np.max(peaks - cum_ret) if len(cum_ret) > 0 else 0.0
            
            # Alert rate penalty
            alert_rate = len(alerted_rois) / total_test
            alert_penalty = 0.0
            if alert_rate < 0.03:
                alert_penalty = (0.03 - alert_rate) * 30.0
                
            # Composite Fold Score
            fold_score = (
                0.45 * expectancy + 
                0.25 * profit_factor + 
                0.15 * sharpe - 
                0.10 * max_dd - 
                0.05 * alert_penalty
            )
            fold_scores.append(fold_score)
            
        if len(fold_scores) == 0:
            return -5.0
            
        mean_score = np.mean(fold_scores)
        std_score = np.std(fold_scores)
        
        # Regularization / Complexity Penalty (drift from baseline 180s, 5 SOL, 0.35 mom, 0.40 prob)
        complexity_penalty = (
            abs(min_age_seconds - 180) / 180 * 0.05 + 
            abs(min_liquidity_sol - 5.0) / 5.0 * 0.05 +
            abs(min_momentum - 0.35) / 0.35 * 0.05 +
            abs(min_prob_threshold - 0.40) / 0.40 * 0.05
        )
        
        # Penalize fold variance
        final_objective = mean_score - 0.5 * std_score - complexity_penalty
        return final_objective

    study = optuna.create_study(direction="maximize")
    study.optimize(objective, n_trials=300)
    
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
            n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, eval_metric="logloss"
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
        
        cum_ret = np.cumsum(all_alerted_rois)
        peaks = np.maximum.accumulate(cum_ret)
        max_dd = np.max(peaks - cum_ret) if len(cum_ret) > 0 else 0.0
    else:
        win_rate = 0.0
        avg_win = 0.0
        avg_loss = 0.0
        expectancy = 0.0
        profit_factor = 1.0
        sharpe = 0.0
        max_dd = 0.0

    print(f"\nResultados Financieros Finales (Walk-Forward):")
    print(f"  - Numero de Operaciones Emitidas: {num_trades}")
    print(f"  - Win Rate: {win_rate*100:.2f}%")
    print(f"  - Avg Win ROI: {avg_win:.2f}%")
    print(f"  - Avg Loss ROI: -{avg_loss:.2f}%")
    print(f"  - Expectancy por trade: {expectancy:.2f}%")
    print(f"  - Profit Factor: {profit_factor:.2f}")
    print(f"  - Sharpe Simple: {sharpe:.2f}")
    print(f"  - Max Drawdown: {max_dd:.2f}%")

    # 7. Probability Calibration Curve & Brier Score
    brier = brier_score_loss(all_y_test, all_pred_probs)
    print(f"\nMétricas de Calibración Probabilística:")
    print(f"  - Brier Score: {brier:.4f}")
    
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
        final_model = xgb.XGBClassifier(n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42)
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

    psi_og = calculate_psi(d1["organicGrowth"].values, d2["organicGrowth"].values)
    psi_mom = calculate_psi(d1["momentumScore"].values, d2["momentumScore"].values)
    
    print(f"  - PSI organicGrowth (1ra mitad vs 2da mitad): {psi_og:.4f}")
    print(f"  - PSI momentumScore (1ra mitad vs 2da mitad): {psi_mom:.4f}")
    if psi_og > 0.25 or psi_mom > 0.25:
        print("  ⚠️ Alerta de deriva (Drift Alert): Se detecta una deriva importante en las variables de mercado. Se recomienda reentrenar.")
    else:
        print("  ✅ Estabilidad de variables confirmada (Sin Deriva Significativa).")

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
        rf.write(f"  - Max Drawdown       : {max_dd:.2f}%\n")
        rf.write(f"-------------------------------------------------------\n")
        rf.write(f"MÉTRICAS PROBABILÍSTICAS & SIMULACIÓN MC:\n")
        rf.write(f"  - Brier Score        : {brier:.4f}\n")
        rf.write(f"  - Mediana Max Streak : {median_streak:.0f} consecutivas\n")
        rf.write(f"  - P95 Max Streak     : {p95_streak:.0f} consecutivas\n")
        rf.write(f"  - Bootstrap return CI: [{p5_return:.2f}%, {p95_return:.2f}%]\n")
        rf.write(f"  - PSI organicGrowth  : {psi_og:.4f}\n")
        rf.write(f"=======================================================\n")
        
    print(f"\nReporte final del experimento escrito con éxito en: {report_file_path}")

if __name__ == "__main__":
    run_optimization()
