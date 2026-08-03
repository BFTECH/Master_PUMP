import os
import pymongo
import numpy as np
import pandas as pd
import datetime
from sklearn.metrics import roc_auc_score, average_precision_score, brier_score_loss
from sklearn.calibration import calibration_curve
import xgboost as xgb
from sklearn.ensemble import RandomForestClassifier, HistGradientBoostingClassifier

def run_deep_audit():
    print("Connecting to MongoDB...")
    client = pymongo.MongoClient("mongodb://127.0.0.1:27017/")
    db = client["master_pump"]
    
    # 1. Verification of DB sizes
    snaps_count = db.featuresnapshots.count_documents({})
    traces_count = db.decisiontraces.count_documents({})
    print(f"Snapshots in DB: {snaps_count} | Traces in DB: {traces_count}")
    
    feature_cols = [
        'momentumScore', 'qualityScore', 'sustainabilityScore', 
        'retention', 'sellPressure', 'churn', 
        'organicGrowth', 'devScore', 'smartMoneyCount',
        'velocity_30s_pct', 'velocity_50swaps_pct', 'acceleration_30s_pct',
        'sell_acceleration_30s', 'ewma_10', 'ewma_30', 'ewma_60', 'ewma_120',
        'shannon_entropy', 'hhi_holdings', 'ofi_30s_pct', 'ofi_100swaps_pct',
        'avg_holder_bayesian_score', 'median_holder_survival_days', 'smart_money_ratio'
    ]
    
    print("Loading data...")
    snap_projection = {"_id": 0, "mint": 1, "timestamp": 1}
    for col in feature_cols:
        snap_projection[f"features.{col}"] = 1
        
    snapshots_cursor = db.featuresnapshots.find({}, snap_projection)
    traces_cursor = db.decisiontraces.find(
        {"needsRoiResolution": False}, 
        {"_id": 0, "token": 1, "roi24h": 1, "tokenAgeAtDecisionMs": 1, "liquidityAtDecision": 1}
    )
    
    snaps_df = pd.DataFrame([
        {"mint": s["mint"], "timestamp": s["timestamp"], **s.get("features", {})}
        for s in snapshots_cursor
    ])
    
    traces_df = pd.DataFrame([
        {
            "mint": t["token"],
            "roi24h": t.get("roi24h", -100.0),
            "age_ms": t.get("tokenAgeAtDecisionMs", 0.0),
            "liquidity": t.get("liquidityAtDecision", 0.0) / 150.0
        }
        for t in traces_cursor if "token" in t
    ])
    
    if len(snaps_df) == 0 or len(traces_df) == 0:
        print("Empty collection(s)")
        return
        
    df = pd.merge(snaps_df, traces_df, on="mint", how="inner")
    print(f"Merged records: {len(df)}")
    
    df = df.sort_values(by="timestamp").reset_index(drop=True)
    
    # Calculate Net ROI
    order_size = 1.0
    k = 0.12
    alpha = 0.75
    effective_liq = np.maximum(df["liquidity"].values, 0.1)
    slippage = k * (order_size / effective_liq) ** alpha
    df["slippage"] = np.minimum(slippage * 100.0, 100.0)
    df["net_roi"] = np.clip(df["roi24h"] - df["slippage"] - 1.0, -100.0, 1000.0)
    
    for col in feature_cols:
        df[col] = pd.to_numeric(df[col], errors='coerce').fillna(0.0)
        
    # Split
    total_len = len(df)
    train_idx = int(total_len * 0.60)
    val_idx = train_idx + int(total_len * 0.20)
    
    df_train = df.iloc[0:train_idx]
    df_val = df.iloc[train_idx:val_idx]
    df_holdout = df.iloc[val_idx:]
    
    X_train = df_train[feature_cols]
    y_train = (df_train['net_roi'] >= 20.0).astype(int)
    X_val = df_val[feature_cols]
    y_val = (df_val['net_roi'] >= 20.0).astype(int)
    X_holdout = df_holdout[feature_cols]
    y_holdout = (df_holdout['net_roi'] >= 20.0).astype(int)
    
    # --- SUBSET ANALYSIS (ALPHA SEARCH) ---
    print("\n--- Niche/Subset Analysis for Alpha Search ---")
    
    # Let's check sub-segments in df_holdout (OOS) directly where net_roi could have positive expectancy
    conditions = [
        ("All holdout", lambda d: d['net_roi'] > -9999),
        ("Liquidity > 15 SOL", lambda d: d['liquidity'] > 15.0),
        ("Liquidity > 30 SOL", lambda d: d['liquidity'] > 30.0),
        ("Age > 120s", lambda d: d['age_ms'] > 120000.0),
        ("Age > 300s", lambda d: d['age_ms'] > 300000.0),
        ("smartMoneyCount >= 2", lambda d: d['smartMoneyCount'] >= 2),
        ("smartMoneyCount >= 5", lambda d: d['smartMoneyCount'] >= 5),
        ("organicGrowth > 0.5", lambda d: d['organicGrowth'] > 0.5),
        ("ofi_30s_pct > 0.7", lambda d: d['ofi_30s_pct'] > 0.7),
        ("ofi_30s_pct < 0.3", lambda d: d['ofi_30s_pct'] < 0.3),
        ("High Liquidity & Mature (>20 SOL, >180s)", lambda d: (d['liquidity'] > 20.0) & (d['age_ms'] > 180000.0)),
        ("Low Slippage (<5%)", lambda d: d['slippage'] < 5.0),
        ("Low Slippage (<2%)", lambda d: d['slippage'] < 2.0),
    ]
    
    for name, cond in conditions:
        sub = df_holdout[cond(df_holdout)]
        n_trades = len(sub)
        if n_trades > 0:
            mean_roi = sub['net_roi'].mean()
            median_roi = sub['net_roi'].median()
            win_rate = (sub['net_roi'] >= 20.0).mean() * 100.0
            pos_rois = sub['net_roi'][sub['net_roi'] > 0]
            neg_rois = sub['net_roi'][sub['net_roi'] < 0]
            pf = pos_rois.sum() / abs(neg_rois.sum()) if neg_rois.sum() != 0 else 1.0
            print(f"  Segment: {name:<50} | N: {n_trades:<5} | WR: {win_rate:.2f}% | Mean ROI: {mean_roi:.2f}% | Med ROI: {median_roi:.2f}% | PF: {pf:.2f}")
        else:
            print(f"  Segment: {name:<50} | N: 0")

    # --- CHAMPION VS CHALLENGER ---
    print("\n--- Champion vs Challenger Models (on Holdout) ---")
    classifiers = {
        "XGBoost": xgb.XGBClassifier(n_estimators=50, max_depth=3, learning_rate=0.08, random_state=42, eval_metric="logloss"),
        "RandomForest": RandomForestClassifier(n_estimators=50, max_depth=5, random_state=42),
        "HistGradientBoosting": HistGradientBoostingClassifier(max_iter=50, max_depth=3, random_state=42)
    }
    
    for name, clf in classifiers.items():
        clf.fit(X_train, y_train)
        probs = clf.predict_proba(X_holdout)[:, 1]
        auc_roc = roc_auc_score(y_holdout, probs)
        auc_pr = average_precision_score(y_holdout, probs)
        brier = brier_score_loss(y_holdout, probs)
        print(f"  Model: {name:<25} | Holdout ROC-AUC: {auc_roc:.4f} | PR-AUC: {auc_pr:.4f} | Brier: {brier:.4f}")

    # --- ABLATION STUDY ---
    print("\n--- Ablation Study (HistGradientBoosting) ---")
    ablation_sets = {
        "Full Features": feature_cols,
        "No Momentum V2": [f for f in feature_cols if not f.startswith("velocity") and not f.startswith("acceleration") and f not in ["ewma_10","ewma_30","ewma_60","ewma_120","ofi_30s_pct","ofi_100swaps_pct","shannon_entropy","hhi_holdings","smart_money_ratio","median_holder_survival_days","avg_holder_bayesian_score"]],
        "Only Momentum V2": [f for f in feature_cols if f.startswith("velocity") or f.startswith("acceleration") or f in ["ewma_10","ewma_30","ewma_60","ewma_120","ofi_30s_pct","ofi_100swaps_pct","shannon_entropy","hhi_holdings","smart_money_ratio","median_holder_survival_days","avg_holder_bayesian_score"]],
        "Only OFI": ["ofi_30s_pct", "ofi_100swaps_pct"],
        "Only Smart Money": ["smartMoneyCount", "smart_money_ratio"],
        "Only V1": ['momentumScore', 'qualityScore', 'sustainabilityScore', 'retention', 'sellPressure', 'churn', 'organicGrowth', 'devScore', 'smartMoneyCount'],
        "Only V2": [f for f in feature_cols if f not in ['momentumScore', 'qualityScore', 'sustainabilityScore', 'retention', 'sellPressure', 'churn', 'organicGrowth', 'devScore', 'smartMoneyCount']]
    }
    
    for name, f_list in ablation_sets.items():
        if len(f_list) == 0: continue
        clf = HistGradientBoostingClassifier(max_iter=50, max_depth=3, random_state=42)
        clf.fit(X_train[f_list], y_train)
        probs = clf.predict_proba(X_holdout[f_list])[:, 1]
        auc_roc = roc_auc_score(y_holdout, probs)
        auc_pr = average_precision_score(y_holdout, probs)
        print(f"  Ablation Set: {name:<25} | Features: {len(f_list):<2} | ROC-AUC: {auc_roc:.4f} | PR-AUC: {auc_pr:.4f}")

if __name__ == "__main__":
    run_deep_audit()
