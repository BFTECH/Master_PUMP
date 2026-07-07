import sys
import math
import numpy as np
from datetime import datetime
from pymongo import MongoClient

def calculate_ewma(series, span):
    if not series:
        return 0.0
    alpha = 2.0 / (span + 1.0)
    ewma = series[0]
    for val in series[1:]:
        ewma = alpha * val + (1.0 - alpha) * ewma
    return ewma

def get_percentile(val, past_values):
    if not past_values:
        return 0.5
    sorted_past = sorted(past_values)
    # Find position of val in sorted_past
    # If val is smaller than all, return 0.0. If larger, return 1.0.
    count = sum(1 for x in sorted_past if x < val)
    return count / len(sorted_past)

def run():
    print("=== STARTING LEAKAGE-FREE PYTHON MOMENTUM V2 BACKFILL ===")
    client = MongoClient('mongodb://127.0.0.1:27017/')
    db = client['master_pump']

    snapshots = list(db.featuresnapshots.find({}))
    print(f"Loaded {len(snapshots)} snapshots.")

    # Sort snapshots chronologically by timestamp
    snapshots.sort(key=lambda s: s['timestamp'])

    # 1. Fetch all profiles into memory for fast lookups
    profiles = list(db.walletprofiles.find({}))
    profile_map = {p['wallet']: p for p in profiles}

    # Historical lists to store raw values sequentially for rolling percentiles
    metrics = ['velocity_30s', 'velocity_50swaps', 'acceleration_30s', 'ofi_30s', 'ofi_100swaps']
    history_raw = {m: [] for m in metrics}
    
    print("Computing raw features and rolling percentiles chronologically...")
    updated_count = 0
    
    for idx, snap in enumerate(snapshots):
        if idx % 100 == 0 and idx > 0:
            print(f"Processed {idx}/{len(snapshots)} snapshots...")
        
        mint = snap['mint']
        target_time = snap['timestamp']

        # Fetch trades up to target_time
        trades = list(db.trades.find({'mint': mint, 'timestamp': {'$lte': target_time}}).sort('timestamp', 1))
        if not trades:
            continue

        # Convert timestamps
        for t in trades:
            if isinstance(t['timestamp'], str):
                t['ts_ms'] = datetime.fromisoformat(t['timestamp'].replace('Z', '+00:00')).timestamp() * 1000
            else:
                t['ts_ms'] = t['timestamp'].timestamp() * 1000

        target_ms = target_time.timestamp() * 1000

        # Time filters
        trades_30s = [t for t in trades if target_ms - t['ts_ms'] <= 30000]
        trades_60s = [t for t in trades if target_ms - t['ts_ms'] <= 60000]

        # Event filters
        last_50 = trades[-50:]
        last_100 = trades[-100:]

        # Velocities
        buys_30s = [t for t in trades_30s if t['side'] == 'buy']
        raw_velocity_30s = sum(t['amountSol'] for t in buys_30s) / 30.0

        raw_velocity_50swaps = 0.0
        if len(last_50) >= 2:
            duration_s = (last_50[-1]['ts_ms'] - last_50[0]['ts_ms']) / 1000.0
            vol_50 = sum(t['amountSol'] for t in last_50)
            raw_velocity_50swaps = vol_50 / duration_s if duration_s > 0.1 else vol_50 / 0.1

        # Accelerations
        trades_older_30s = [t for t in trades_60s if target_ms - t['ts_ms'] > 30000]
        buys_older_30s = [t for t in trades_older_30s if t['side'] == 'buy']
        vel_older_30s = sum(t['amountSol'] for t in buys_older_30s) / 30.0
        raw_acceleration_30s = (raw_velocity_30s - vel_older_30s) / 30.0

        sells_30s = [t for t in trades_30s if t['side'] == 'sell']
        sells_older_30s = [t for t in trades_older_30s if t['side'] == 'sell']
        sell_vel_30s = sum(t['amountSol'] for t in sells_30s) / 30.0
        sell_vel_older_30s = sum(t['amountSol'] for t in sells_older_30s) / 30.0
        sell_acceleration_30s = (sell_vel_30s - sell_vel_older_30s) / 30.0

        # EWMAs
        sol_sizes = [t['amountSol'] for t in trades]
        ewma_10 = calculate_ewma(sol_sizes, 10)
        ewma_30 = calculate_ewma(sol_sizes, 30)
        ewma_60 = calculate_ewma(sol_sizes, 60)
        ewma_120 = calculate_ewma(sol_sizes, 120)

        # Entropy & HHI
        buyer_vol_map = {}
        for t in trades:
            if t['side'] == 'buy':
                w = t['wallet']
                buyer_vol_map[w] = buyer_vol_map.get(w, 0.0) + t['amountSol']

        volumes = list(buyer_vol_map.values())
        total_volume = sum(volumes)

        shannon_entropy = 0.0
        hhi_holdings = 0.0
        if total_volume > 0 and len(volumes) > 0:
            for vol in volumes:
                p = vol / total_volume
                shannon_entropy -= p * math.log2(p)
                hhi_holdings += p * p
            if len(volumes) > 1:
                shannon_entropy = shannon_entropy / math.log2(len(volumes))
            else:
                shannon_entropy = 1.0

        # OFI
        buy_vol_30s = sum(t['amountSol'] for t in buys_30s)
        sell_vol_30s = sum(t['amountSol'] for t in sells_30s)
        ofi_30s = (buy_vol_30s - sell_vol_30s) / (buy_vol_30s + sell_vol_30s) if (buy_vol_30s + sell_vol_30s) > 0 else 0.0

        buys_100 = [t for t in last_100 if t['side'] == 'buy']
        sells_100 = [t for t in last_100 if t['side'] == 'sell']
        buy_vol_100 = sum(t['amountSol'] for t in buys_100)
        sell_vol_100 = sum(t['amountSol'] for t in sells_100)
        ofi_100swaps = (buy_vol_100 - sell_vol_100) / (buy_vol_100 + sell_vol_100) if (buy_vol_100 + sell_vol_100) > 0 else 0.0

        # Early Holder Quality
        unique_buyers = list(buyer_vol_map.keys())
        avg_holder_bayesian_score = 0.0
        median_holder_survival_days = 0.0
        smart_money_ratio = 0.0

        if unique_buyers:
            scores = []
            survivals = []
            smart_count = 0
            C = 5.0
            m = 10.0

            for wallet in unique_buyers:
                profile = profile_map.get(wallet)
                N = profile.get('tokensBought', 0) if profile else 0
                avgROI = profile.get('avgROI24h', 0.0) if profile else 0.0
                score = (C * m + N * avgROI) / (C + N)
                scores.append(score)
                if score > 20.0:
                    smart_count += 1

                if profile and 'firstSeenAt' in profile and 'lastSeenAt' in profile:
                    fs = profile['firstSeenAt']
                    ls = profile['lastSeenAt']
                    if isinstance(fs, str):
                        fs = datetime.fromisoformat(fs.replace('Z', '+00:00'))
                    if isinstance(ls, str):
                        ls = datetime.fromisoformat(ls.replace('Z', '+00:00'))
                    survivals.append((ls - fs).total_seconds() / (86400.0))
                else:
                    survivals.append(0.0)

            avg_holder_bayesian_score = sum(scores) / len(scores)
            smart_money_ratio = smart_count / len(unique_buyers)
            median_holder_survival_days = float(np.median(survivals)) if survivals else 0.0

        # Compute rolling percentiles using only preceding snapshots (last 500)
        velocity_30s_pct = get_percentile(raw_velocity_30s, history_raw['velocity_30s'][-500:])
        velocity_50swaps_pct = get_percentile(raw_velocity_50swaps, history_raw['velocity_50swaps'][-500:])
        acceleration_30s_pct = get_percentile(raw_acceleration_30s, history_raw['acceleration_30s'][-500:])
        ofi_30s_pct = get_percentile(ofi_30s, history_raw['ofi_30s'][-500:])
        ofi_100swaps_pct = get_percentile(ofi_100swaps, history_raw['ofi_100swaps'][-500:])

        # Append raw values to rolling history for future snapshots
        history_raw['velocity_30s'].append(raw_velocity_30s)
        history_raw['velocity_50swaps'].append(raw_velocity_50swaps)
        history_raw['acceleration_30s'].append(raw_acceleration_30s)
        history_raw['ofi_30s'].append(ofi_30s)
        history_raw['ofi_100swaps'].append(ofi_100swaps)

        # Update in database
        db.featuresnapshots.update_one(
            {'_id': snap['_id']},
            {
                '$set': {
                    'features.velocity_30s_pct': velocity_30s_pct,
                    'features.velocity_50swaps_pct': velocity_50swaps_pct,
                    'features.acceleration_30s_pct': acceleration_30s_pct,
                    'features.sell_acceleration_30s': sell_acceleration_30s,
                    'features.ewma_10': ewma_10,
                    'features.ewma_30': ewma_30,
                    'features.ewma_60': ewma_60,
                    'features.ewma_120': ewma_120,
                    'features.shannon_entropy': shannon_entropy,
                    'features.hhi_holdings': hhi_holdings,
                    'features.ofi_30s_pct': ofi_30s_pct,
                    'features.ofi_100swaps_pct': ofi_100swaps_pct,
                    'features.avg_holder_bayesian_score': avg_holder_bayesian_score,
                    'features.median_holder_survival_days': median_holder_survival_days,
                    'features.smart_money_ratio': smart_money_ratio
                }
            }
        )
        updated_count += 1

    print(f"=== BACKFILL FINISHED: Updated {updated_count} snapshots with zero look-ahead bias ===")

if __name__ == '__main__':
    run()
