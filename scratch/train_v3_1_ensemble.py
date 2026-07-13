import os
import pymongo
import pandas as pd
import numpy as np
import json
import math
from sklearn.model_selection import KFold
import lightgbm as lgb

def calculate_decayed_ofi(trades, eval_time_ms, half_life_seconds):
    lambda_val = math.log(2) / (half_life_seconds * 1000)
    ofi = 0.0
    for t in trades:
        trade_time_ms = int(t['timestamp'].timestamp() * 1000)
        diff_ms = eval_time_ms - trade_time_ms
        if diff_ms < 0:
            continue
        side_sign = 1.0 if t['side'] == 'buy' else -1.0
        weight = math.exp(-lambda_val * diff_ms)
        ofi += side_sign * float(t.get('amountSol', 0)) * weight
    return ofi

def calculate_slope(y):
    n = len(y)
    if n < 2:
        return 0.0
    x = np.arange(n)
    denom = n * np.sum(x**2) - np.sum(x)**2
    if denom == 0:
        return 0.0
    slope = (n * np.sum(x * y) - np.sum(x) * np.sum(y)) / denom
    return float(slope)

def calculate_volatility(y):
    if len(y) < 2:
        return 0.0
    return float(np.std(y, ddof=1))

def calculate_persistence(y):
    n = len(y)
    if n < 3:
        return 0.0
    y_mean = np.mean(y)
    num = 0.0
    den = 0.0
    for i in range(n - 1):
        num += (y[i] - y_mean) * (y[i+1] - y_mean)
    for i in range(n):
        den += (y[i] - y_mean)**2
    if den == 0:
        return 0.0
    return float(num / den)

def calculate_curvature(y):
    n = len(y)
    if n < 3:
        return 0.0
    curvature_sum = 0.0
    for i in range(2, n):
        curvature_sum += (y[i] - 2 * y[i - 1] + y[i - 2])
    return float(curvature_sum / (n - 2))

def convert_lgb_to_json(booster):
    dump = booster.dump_model()
    base_score = dump.get('average_output', 0.0)
    trees_json = []
    
    def parse_node(node):
        if 'leaf_value' in node:
            return {'leaf_value': float(node['leaf_value'])}
        
        # In LGBM dump, split_feature is represented by index/name
        # e.g., 'split_feature': 'column_0' or the name
        feat = node.get('split_feature')
        threshold = float(node.get('threshold', 0.0))
        left = parse_node(node['left_child'])
        right = parse_node(node['right_child'])
        
        return {
            'split_feature': feat,
            'threshold': threshold,
            'left_child': left,
            'right_child': right
        }
        
    for tree in dump['tree_info']:
        trees_json.append(parse_node(tree['tree_structure']))
        
    return {
        'base_score': float(base_score),
        'trees': trees_json
    }

def train_pipeline():
    print("Connecting to MongoDB...")
    mongo_uri = os.environ.get("MONGO_URI", "mongodb://127.0.0.1:27017/master_pump")
    client = pymongo.MongoClient(mongo_uri)
    db = client["master_pump"]
    
    # Load smart wallets list for SM ratio calculations
    print("Fetching Smart Wallets...")
    smart_wallets_set = set()
    for sw in db["smartwallets"].find({}, {"wallet": 1}):
        smart_wallets_set.add(sw["wallet"])
    
    print("Fetching resolved tokens...")
    # Tokens with ROI resolved (older than 24h)
    cursor = db["tokens"].find({"status": {"$in": ["graduated", "dead", "rugged"]}})
    tokens = list(cursor)
    
    if len(tokens) == 0:
        print("❌ No resolved tokens found in DB to train on. Fetching candidates/all as fallback.")
        tokens = list(db["tokens"].find().limit(500))
        
    print(f"Loaded {len(tokens)} tokens for feature extraction.")
    
    data_rows = []
    
    sol_price_usd = 150.0 # Default fallback
    try:
        sol_price_res = db["systemhealth"].find_one({"key": "defi_llama_sol_price"})
        if sol_price_res:
            sol_price_usd = float(sol_price_res.get("price", 150.0))
    except:
        pass

    for idx, token in enumerate(tokens):
        mint = token["mint"]
        trades = list(db["trades"].find({"mint": mint}).sort("timestamp", 1))
        
        if len(trades) < 3:
            continue # Needs minimum activity to calculate 13 snapshots
            
        launch_time = trades[0]["timestamp"]
        launch_time_ms = int(launch_time.timestamp() * 1000)
        
        # 13 snapshots from 0 to 180s every 15s
        steps = 13
        step_interval_ms = 15 * 1000
        
        snapshot_data = []
        balances = {}
        total_circulating = 0
        virtual_sol = 30.0
        
        trade_idx = 0
        
        for step in range(steps):
            step_time_ms = launch_time_ms + step * step_interval_ms
            
            while trade_idx < len(trades) and int(trades[trade_idx]["timestamp"].timestamp() * 1000) <= step_time_ms:
                t = trades[trade_idx]
                wallet = t["wallet"]
                amount_token = float(t.get("amountToken", 0.0))
                amount_sol = float(t.get("amountSol", 0.0))
                
                if t["side"] == "buy":
                    balances[wallet] = balances.get(wallet, 0.0) + amount_token
                    total_circulating += amount_token
                    virtual_sol += amount_sol
                else:
                    balances[wallet] = balances.get(wallet, 0.0) - amount_token
                    if balances[wallet] < 0:
                        balances[wallet] = 0.0
                    virtual_sol -= amount_sol
                trade_idx += 1
                
            virtual_sol = max(30.0, virtual_sol)
            trades_up_to_step = trades[:trade_idx]
            
            # OFI
            ofi15s = calculate_decayed_ofi(trades_up_to_step, step_time_ms, 15)
            ofi60s = calculate_decayed_ofi(trades_up_to_step, step_time_ms, 60)
            
            # MC
            price_sol = 0.0
            if len(trades_up_to_step) > 0:
                last_trade = trades_up_to_step[-1]
                t_amt = float(last_trade.get("amountToken", 0))
                if t_amt > 0:
                    price_sol = float(last_trade.get("amountSol", 0)) / t_amt
            mc_usd = price_sol * 1000000000 * sol_price_usd
            
            # Liquidity
            liq_usd = virtual_sol * sol_price_usd
            
            # Entropy
            entropy = 0.0
            for bal in balances.values():
                if bal > 0.01:
                    p = bal / (total_circulating if total_circulating > 0 else 1.0)
                    entropy -= p * math.log(p)
                    
            # Smart Money Ratio
            sm_buyers = 0
            unique_buyers = list(balances.keys())
            for w in unique_buyers:
                if w in smart_wallets_set:
                    sm_buyers += 1
            sm_ratio = sm_buyers / len(unique_buyers) if len(unique_buyers) > 0 else 0.0
            
            # Velocity
            window_start_30s = step_time_ms - 30000
            buys_30s = len([t for t in trades_up_to_step if t["side"] == "buy" and int(t["timestamp"].timestamp() * 1000) >= window_start_30s])
            
            snapshot_data.append({
                'ofi15s': ofi15s,
                'ofi60s': ofi60s,
                'mcUsd': mc_usd,
                'liqUsd': liq_usd,
                'entropy': entropy,
                'smartMoneyRatio': sm_ratio,
                'velocity': buys_30s
            })
            
        ofi15s_arr = [s['ofi15s'] for s in snapshot_data]
        ofi60s_arr = [s['ofi60s'] for s in snapshot_data]
        mc_arr = [s['mcUsd'] for s in snapshot_data]
        liq_arr = [s['liqUsd'] for s in snapshot_data]
        entropy_arr = [s['entropy'] for s in snapshot_data]
        
        row = {
            'mint': mint,
            'timestamp': token.get('firstSeenAt', launch_time),
            # Calculate target ROI from real production traces or defaults
            'roi_real': float(token.get('roi24h', 0.0) if token.get('roi24h') is not None else 0.0),
            # Features
            'ofi_15s_slope': calculate_slope(ofi15sArr := ofi15s_arr),
            'ofi_15s_volatility': calculate_volatility(ofi15sArr),
            'ofi_15s_persistence': calculate_persistence(ofi15sArr),
            'ofi_60s_slope': calculate_slope(ofi60sArr := ofi60s_arr),
            'ofi_60s_volatility': calculate_volatility(ofi60sArr),
            'ofi_60s_persistence': calculate_persistence(ofi60sArr),
            'mc_slope': calculate_slope(mc_arr),
            'mc_curvature': calculate_curvature(mc_arr),
            'liq_slope': calculate_slope(liq_arr),
            'entropy_slope': calculate_slope(entropy_arr),
            'smart_money_ratio_final': float(snapshot_data[-1]['smartMoneyRatio']),
            'velocity_final': float(snapshot_data[-1]['velocity'])
        }
        data_rows.append(row)
        
        if (idx + 1) % 100 == 0:
            print(f"Processed features for {idx + 1} tokens...")
            
    df = pd.DataFrame(data_rows)
    if len(df) < 20:
        print("❌ Not enough training samples. Need at least 20 resolved tokens.")
        return
        
    print(f"Dataset compiled. Shape: {df.shape}")
    
    # Sort chronologically for temporal split
    df = df.sort_values(by='timestamp')
    
    feature_cols = [
        'ofi_15s_slope', 'ofi_15s_volatility', 'ofi_15s_persistence',
        'ofi_60s_slope', 'ofi_60s_volatility', 'ofi_60s_persistence',
        'mc_slope', 'mc_curvature', 'liq_slope', 'entropy_slope',
        'smart_money_ratio_final', 'velocity_final'
    ]
    
    X = df[feature_cols]
    
    # 1. Target A: Survival (ROI > -80%)
    # -80% means target value is 1 if it survives, 0 if it rugs
    y_survival = (df['roi_real'] > -80.0).astype(int)
    
    # 2. Target B: Log-ROI net of cost (for survivors)
    # y = sign(ROI) * ln(1 + |ROI|)
    costs = 2.0 # 2% default slippage + tx fee
    roi_net = df['roi_real'] - costs
    y_log_roi = np.sign(roi_net) * np.log1p(np.abs(roi_net))
    
    print("\nTraining Model A: P-Survival...")
    # Train LGBM Classifier
    train_data_a = lgb.Dataset(X, label=y_survival)
    params_a = {
        'objective': 'binary',
        'metric': 'binary_logloss',
        'learning_rate': 0.05,
        'max_depth': 4,
        'num_leaves': 15,
        'min_data_in_leaf': 5,
        'verbose': -1
    }
    model_a = lgb.train(params_a, train_data_a, num_boost_round=100)
    
    print("Training Model B: Expected ROI (Median, Quantile 50)...")
    # Train LGBM Regressor for Median ROI
    train_data_b = lgb.Dataset(X, label=y_log_roi)
    params_b = {
        'objective': 'quantile',
        'alpha': 0.5,
        'learning_rate': 0.05,
        'max_depth': 4,
        'num_leaves': 15,
        'min_data_in_leaf': 5,
        'verbose': -1
    }
    model_b = lgb.train(params_b, train_data_b, num_boost_round=100)
    
    print("Training Model B_low: Quantile 10 (Lower Bound)...")
    params_b_low = params_b.copy()
    params_b_low['alpha'] = 0.1
    model_b_low = lgb.train(params_b_low, train_data_b, num_boost_round=100)
    
    print("Training Model B_high: Quantile 90 (Upper Bound)...")
    params_b_high = params_b.copy()
    params_b_high['alpha'] = 0.9
    model_b_high = lgb.train(params_b_high, train_data_b, num_boost_round=100)
    
    # 3. Model C: Meta-Labeler
    # Predicts if real ROI is > 0 based on features and out-of-sample Model A & B predictions
    print("\nTraining Model C: Meta-Labeler (Out-of-sample Stacking)...")
    kf = KFold(n_splits=5, shuffle=False)
    meta_features = []
    
    for train_idx, val_idx in kf.split(X):
        X_tr, X_val = X.iloc[train_idx], X.iloc[val_idx]
        y_surv_tr = y_survival.iloc[train_idx]
        y_log_tr = y_log_roi.iloc[train_idx]
        
        # Fit models on fold train
        ds_a = lgb.Dataset(X_tr, label=y_surv_tr)
        m_a = lgb.train(params_a, ds_a, num_boost_round=50)
        
        ds_b = lgb.Dataset(X_tr, label=y_log_tr)
        m_b = lgb.train(params_b, ds_b, num_boost_round=50)
        
        # Predict on fold val
        pred_a = m_a.predict(X_val)
        pred_b = m_b.predict(X_val)
        
        for idx, original_idx in enumerate(val_idx):
            meta_features.append({
                'original_idx': original_idx,
                'pred_a': float(pred_a[idx]),
                'pred_b': float(pred_b[idx])
            })
            
    meta_df = pd.DataFrame(meta_features).sort_values(by='original_idx')
    
    # Combine original features with fold predictions to train Meta-Labeler
    X_meta = X.copy()
    X_meta['pred_survival'] = meta_df['pred_a'].values
    X_meta['pred_roi'] = meta_df['pred_b'].values
    
    # Target for Meta-Labeler: did the trade make a profit?
    y_meta = (df['roi_real'] > 0.0).astype(int)
    
    train_data_c = lgb.Dataset(X_meta, label=y_meta)
    params_c = {
        'objective': 'binary',
        'metric': 'binary_logloss',
        'learning_rate': 0.05,
        'max_depth': 3,
        'num_leaves': 7,
        'min_data_in_leaf': 5,
        'verbose': -1
    }
    model_c = lgb.train(params_c, train_data_c, num_boost_round=80)
    
    # Serialize Models to JSON
    print("\nSerializing and exporting models to JSON trees...")
    models_dir = "/root/workspace/master_pump/src/engines/alpha/models"
    os.makedirs(models_dir, exist_ok=True)
    
    with open(os.path.join(models_dir, "model_a_survival.json"), "w") as f:
        json.dump(convert_lgb_to_json(model_a), f, indent=2)
        
    with open(os.path.join(models_dir, "model_b_roi_q50.json"), "w") as f:
        json.dump(convert_lgb_to_json(model_b), f, indent=2)
        
    with open(os.path.join(models_dir, "model_b_roi_q10.json"), "w") as f:
        json.dump(convert_lgb_to_json(model_b_low), f, indent=2)
        
    with open(os.path.join(models_dir, "model_b_roi_q90.json"), "w") as f:
        json.dump(convert_lgb_to_json(model_b_high), f, indent=2)
        
    # Model C has 2 additional columns in feature matrix
    with open(os.path.join(models_dir, "model_c_meta.json"), "w") as f:
        json.dump(convert_lgb_to_json(model_c), f, indent=2)
        
    print("✅ Stacking Ensemble Models successfully trained and written to JSON!")

if __name__ == "__main__":
    train_pipeline()
