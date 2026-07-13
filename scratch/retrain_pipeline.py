import os
import pymongo
import numpy as np
import pandas as pd
import datetime
import json
import xgboost as xgb
from sklearn.linear_model import LogisticRegression

# Configuration
DB_URI = "mongodb://127.0.0.1:27017/"
DB_NAME = "master_pump"
EMBARGO_WINDOW_SECONDS = 2 * 60 * 60 # 2 hours

def calculate_slope(arr):
    if len(arr) < 2:
        return 0.0
    x = np.arange(len(arr))
    slope, _ = np.polyfit(x, arr, 1)
    return float(slope)

def calculate_volatility(arr):
    if len(arr) < 2:
        return 0.0
    return float(np.std(arr))

def calculate_persistence(arr):
    if len(arr) < 2:
        return 0.0
    diffs = np.diff(arr)
    same_sign = np.sum(diffs[:-1] * diffs[1:] > 0)
    return float(same_sign / (len(diffs) - 1)) if len(diffs) > 1 else 0.0

def calculate_curvature(arr):
    if len(arr) < 3:
        return 0.0
    diffs = np.diff(arr)
    curvature = np.diff(diffs)
    return float(np.mean(curvature))

def calculate_decayed_ofi(trades, timestamp_ms, lookback_seconds=15):
    cutoff = timestamp_ms - lookback_seconds * 1000
    recent = [t for t in trades if int(t['timestamp'].timestamp() * 1000) >= cutoff]
    if not recent:
        return 0.0
    val = 0.0
    for t in recent:
        side_mult = 1.0 if t['side'] == 'buy' else -1.0
        val += float(t.get('amountToken', 0.0)) * side_mult
    return val

def convert_xgb_to_json(model):
    booster = model.get_booster()
    dump = booster.get_dump(dump_format='json')
    trees_json = []
    
    # XGBoost base margin defaults to 0.5, representing a logit of 0.0
    base_score = 0.0
    
    def parse_node(node):
        if 'leaf' in node:
            return {'leaf_value': float(node['leaf'])}
        children = node.get('children', [])
        left = {}
        right = {}
        if len(children) >= 2:
            left = parse_node(children[0])
            right = parse_node(children[1])
        return {
            'split_feature': node.get('split'),
            'threshold': float(node.get('split_condition', 0.0)),
            'left_child': left,
            'right_child': right
        }
        
    for tree_str in dump:
        tree = json.loads(tree_str)
        trees_json.append(parse_node(tree))
        
    return {
        'base_score': float(base_score),
        'trees': trees_json
    }

def calibrate_model_tree(tree_dict, w, b):
    # Calibrate logit = w * logit + b
    # Multiply all leaf values by w
    # Update base_score by w * base_score + b
    calibrated = {
        'base_score': float(w * tree_dict['base_score'] + b),
        'trees': []
    }
    
    def calibrate_node(node):
        if 'leaf_value' in node:
            return {'leaf_value': float(node['leaf_value'] * w)}
        return {
            'split_feature': node['split_feature'],
            'threshold': node['threshold'],
            'left_child': calibrate_node(node['left_child']),
            'right_child': calibrate_node(node['right_child'])
        }
        
    for tree in tree_dict['trees']:
        calibrated['trees'].append(calibrate_node(tree))
        
    return calibrated

def run_retrain():
    print("Connecting to MongoDB...")
    client = pymongo.MongoClient(DB_URI)
    db = client[DB_NAME]
    
    print("Fetching Smart Wallets...")
    smart_wallets_set = set()
    for sw in db["smartwallets"].find({}, {"wallet": 1}):
        smart_wallets_set.add(sw["wallet"])
        
    print("Fetching resolved tokens...")
    cursor = db["tokens"].find({"status": {"$in": ["graduated", "dead", "rugged"]}}).sort("firstSeenAt", -1).limit(2000)
    tokens = list(cursor)
    
    if len(tokens) == 0:
        print("❌ No resolved tokens found in DB. Falling back to active candidate limit 200.")
        tokens = list(db["tokens"].find().limit(200))
        
    print(f"Loaded {len(tokens)} tokens for feature extraction.")
    data_rows = []
    
    for idx, token in enumerate(tokens):
        mint = token["mint"]
        trades = list(db["trades"].find({"mint": mint}).sort("timestamp", 1))
        
        if len(trades) < 3:
            continue
            
        launch_time = trades[0]["timestamp"]
        launch_time_ms = int(launch_time.timestamp() * 1000)
        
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
            
            ofi15s = calculate_decayed_ofi(trades_up_to_step, step_time_ms, 15)
            ofi60s = calculate_decayed_ofi(trades_up_to_step, step_time_ms, 60)
            
            price_sol = 0.0
            if len(trades_up_to_step) > 0:
                last_trade = trades_up_to_step[-1]
                t_amt = float(last_trade.get("amountToken", 0))
                if t_amt > 0:
                    price_sol = float(last_trade.get("amountSol", 0)) / t_amt
            
            mc = price_sol * 1000000000 * 150.0
            liq = (virtual_sol * 150.0) * 2.0
            
            # Entropy
            active_bals = [b for b in balances.values() if b > 0.0]
            tot = sum(active_bals)
            entropy = 0.0
            if tot > 0.0:
                for b in active_bals:
                    p = b / tot
                    entropy -= p * np.log2(p)
                    
            # Smart money ratio
            sm_ratio = 0.0
            active_sm_wallets = [w for w in balances.keys() if w in smart_wallets_set and balances[w] > 0.0]
            if len(balances) > 0:
                sm_ratio = len(active_sm_wallets) / len(balances)
                
            velocity = len(trades_up_to_step)
            
            snapshot_data.append({
                'ofi15s': ofi15s,
                'ofi60s': ofi60s,
                'mc': mc,
                'liq': liq,
                'entropy': entropy,
                'smartMoneyRatio': sm_ratio,
                'velocity': velocity
            })
            
        ofi15s_arr = [s['ofi15s'] for s in snapshot_data]
        ofi60s_arr = [s['ofi60s'] for s in snapshot_data]
        mc_arr = [s['mc'] for s in snapshot_data]
        liq_arr = [s['liq'] for s in snapshot_data]
        entropy_arr = [s['entropy'] for s in snapshot_data]
        
        row = {
            'mint': mint,
            'timestamp': token.get('firstSeenAt', launch_time),
            'roi_real': float(token.get('roi24h', 0.0) if token.get('roi24h') is not None else 0.0),
            'ofi_15s_slope': calculate_slope(ofi15s_arr),
            'ofi_15s_volatility': calculate_volatility(ofi15s_arr),
            'ofi_15s_persistence': calculate_persistence(ofi15s_arr),
            'ofi_60s_slope': calculate_slope(ofi60s_arr),
            'ofi_60s_volatility': calculate_volatility(ofi60s_arr),
            'ofi_60s_persistence': calculate_persistence(ofi60s_arr),
            'mc_slope': calculate_slope(mc_arr),
            'mc_curvature': calculate_curvature(mc_arr),
            'liq_slope': calculate_slope(liq_arr),
            'entropy_slope': calculate_slope(entropy_arr),
            'smart_money_ratio_final': float(snapshot_data[-1]['smartMoneyRatio']),
            'velocity_final': float(snapshot_data[-1]['velocity'])
        }
        data_rows.append(row)
        
    df = pd.DataFrame(data_rows)
    if len(df) < 10:
        print("❌ Not enough data samples to run retraining.")
        return
        
    print(f"Dataset compiled. Shape: {df.shape}")
    
    # Sort chronologically for Purged & Embargoed TimeSeries Split
    df = df.sort_values(by='timestamp').reset_index(drop=True)
    
    feature_cols = [
        'ofi_15s_slope', 'ofi_15s_volatility', 'ofi_15s_persistence',
        'ofi_60s_slope', 'ofi_60s_volatility', 'ofi_60s_persistence',
        'mc_slope', 'mc_curvature', 'liq_slope', 'entropy_slope',
        'smart_money_ratio_final', 'velocity_final'
    ]
    X = df[feature_cols]
    y_survival = (df['roi_real'] > -80.0).astype(int)
    
    costs = 2.0
    roi_net = df['roi_real'] - costs
    y_log_roi = np.sign(roi_net) * np.log1p(np.abs(roi_net))
    
    n_samples = len(df)
    n_splits = 5
    split_size = n_samples // n_splits
    
    meta_features = []
    
    for fold in range(1, n_splits):
        train_end_idx = fold * split_size
        train_idx = list(range(train_end_idx))
        
        train_end_time = df.loc[train_idx[-1], 'timestamp']
        val_start_time = train_end_time + datetime.timedelta(seconds=EMBARGO_WINDOW_SECONDS)
        
        val_candidates = df.iloc[train_end_idx:]
        val_idx = val_candidates[val_candidates['timestamp'] >= val_start_time].index.tolist()
        
        if len(val_idx) == 0:
            continue
            
        X_tr = X.iloc[train_idx]
        y_tr_surv = y_survival.iloc[train_idx]
        y_tr_log = y_log_roi.iloc[train_idx]
        
        X_val = X.iloc[val_idx]
        
        # Fit models on fold train using XGBoost
        if len(np.unique(y_tr_surv)) < 2:
            pred_a = np.ones(len(X_val)) * float(y_tr_surv.iloc[0])
        else:
            m_a = xgb.XGBClassifier(n_estimators=50, max_depth=4, learning_rate=0.05, random_state=42)
            m_a.fit(X_tr, y_tr_surv)
            pred_a = m_a.predict_proba(X_val)[:, 1]
        
        m_b = xgb.XGBRegressor(n_estimators=50, max_depth=4, learning_rate=0.05, objective='reg:quantileerror', quantile_alpha=0.5, random_state=42)
        m_b.fit(X_tr, y_tr_log)
        
        pred_b = m_b.predict(X_val)
        
        for i, val_orig_idx in enumerate(val_idx):
            meta_features.append({
                'original_idx': val_orig_idx,
                'pred_a': float(pred_a[i]),
                'pred_b': float(pred_b[i])
            })
            
    meta_df = pd.DataFrame(meta_features).sort_values(by='original_idx')
    
    matched_indices = meta_df['original_idx'].values
    X_meta = X.iloc[matched_indices].copy()
    X_meta['pred_survival'] = meta_df['pred_a'].values
    X_meta['pred_roi'] = meta_df['pred_b'].values
    y_meta = (df.iloc[matched_indices]['roi_real'] > 0.0).astype(int)
    
    # 1. Train models on full dataset using XGBoost
    print("Training full Model A...")
    if len(np.unique(y_survival)) < 2:
        model_a = xgb.XGBClassifier(n_estimators=1, max_depth=1, learning_rate=0.05, random_state=42)
        X_dummy = pd.DataFrame([[0.0] * len(X.columns)] * 2, columns=X.columns)
        y_dummy = pd.Series([0, 1])
        model_a.fit(X_dummy, y_dummy)
    else:
        model_a = xgb.XGBClassifier(n_estimators=100, max_depth=4, learning_rate=0.05, random_state=42)
        model_a.fit(X, y_survival)
    
    print("Training full Model B...")
    model_b = xgb.XGBRegressor(n_estimators=100, max_depth=4, learning_rate=0.05, objective='reg:quantileerror', quantile_alpha=0.5, random_state=42)
    model_b.fit(X, y_log_roi)
    
    print("Training full Model B_low...")
    model_b_low = xgb.XGBRegressor(n_estimators=100, max_depth=4, learning_rate=0.05, objective='reg:quantileerror', quantile_alpha=0.1, random_state=42)
    model_b_low.fit(X, y_log_roi)
    
    print("Training full Model B_high...")
    model_b_high = xgb.XGBRegressor(n_estimators=100, max_depth=4, learning_rate=0.05, objective='reg:quantileerror', quantile_alpha=0.9, random_state=42)
    model_b_high.fit(X, y_log_roi)
    
    # 2. Platt Scaling Calibration for Model A
    print("Calibrating Model A probabilities via Platt Scaling...")
    fold_logits = []
    fold_labels = []
    
    for fold in range(1, n_splits):
        train_end_idx = fold * split_size
        train_idx = list(range(train_end_idx))
        train_end_time = df.loc[train_idx[-1], 'timestamp']
        val_start_time = train_end_time + datetime.timedelta(seconds=EMBARGO_WINDOW_SECONDS)
        val_candidates = df.iloc[train_end_idx:]
        val_idx = val_candidates[val_candidates['timestamp'] >= val_start_time].index.tolist()
        
        if len(val_idx) == 0:
            continue
            
        X_tr = X.iloc[train_idx]
        y_tr_surv = y_survival.iloc[train_idx]
        X_val = X.iloc[val_idx]
        
        if len(np.unique(y_tr_surv)) < 2:
            val = 15.0 if y_tr_surv.iloc[0] == 1 else -15.0
            pred_a_logit = np.ones(len(X_val)) * val
        else:
            m_a = xgb.XGBClassifier(n_estimators=50, max_depth=4, learning_rate=0.05, random_state=42)
            m_a.fit(X_tr, y_tr_surv)
            dval = xgb.DMatrix(X_val)
            pred_a_logit = m_a.get_booster().predict(dval, output_margin=True)
        
        fold_logits.extend(pred_a_logit)
        fold_labels.extend(y_survival.iloc[val_idx].values)
        
    logits_arr = np.array(fold_logits).reshape(-1, 1)
    labels_arr = np.array(fold_labels)
    
    if len(np.unique(labels_arr)) < 2:
        w = 1.0
        b = 15.0 if len(labels_arr) > 0 and labels_arr[0] == 1 else -15.0
    else:
        lr = LogisticRegression()
        lr.fit(logits_arr, labels_arr)
        w = float(lr.coef_[0][0])
        b = float(lr.intercept_[0])
    print(f"Calibration coefficients: w={w:.4f}, b={b:.4f}")
    
    # Convert and Calibrate Model A
    model_a_json = convert_xgb_to_json(model_a)
    model_a_calibrated = calibrate_model_tree(model_a_json, w, b)
    
    # 3. Train Model C using XGBoost
    print("Training Meta-Labeler Model C...")
    if len(np.unique(y_meta)) < 2:
        model_c = xgb.XGBClassifier(n_estimators=1, max_depth=1, learning_rate=0.05, random_state=42)
        X_dummy = pd.DataFrame([[0.0] * len(X_meta.columns)] * 2, columns=X_meta.columns)
        y_dummy = pd.Series([0, 1])
        model_c.fit(X_dummy, y_dummy)
    else:
        model_c = xgb.XGBClassifier(n_estimators=80, max_depth=3, learning_rate=0.05, random_state=42)
        model_c.fit(X_meta, y_meta)
    
    # 4. Serialize and upload to MongoDB
    def upload_model(key, base_score, trees):
        db["systemmodels"].update_one(
            {"modelKey": key},
            {
                "$set": {
                    "baseScore": float(base_score),
                    "trees": trees,
                    "updatedAt": datetime.datetime.now()
                }
            },
            upsert=True
        )
        print(f"Uploaded model '{key}' to MongoDB.")
        
    model_b_json = convert_xgb_to_json(model_b)
    model_b_low_json = convert_xgb_to_json(model_b_low)
    model_b_high_json = convert_xgb_to_json(model_b_high)
    model_c_json = convert_xgb_to_json(model_c)
    
    upload_model("model_a_survival", model_a_calibrated["base_score"], model_a_calibrated["trees"])
    upload_model("model_b_roi_q50", model_b_json["base_score"], model_b_json["trees"])
    upload_model("model_b_roi_q10", model_b_low_json["base_score"], model_b_low_json["trees"])
    upload_model("model_b_roi_q90", model_b_high_json["base_score"], model_b_high_json["trees"])
    upload_model("model_c_meta", model_c_json["base_score"], model_c_json["trees"])
    
    print("Retraining and DB upload completed successfully.")

if __name__ == "__main__":
    run_retrain()
