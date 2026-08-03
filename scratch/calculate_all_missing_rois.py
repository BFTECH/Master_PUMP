import pymongo
import datetime

client = pymongo.MongoClient('mongodb://127.0.0.1:27017/')
db = client['master_pump']

print("Finding shadow alerts missing ROI...")
alerts_to_update = list(db['alerts'].find({
    'isShadow': True,
    'shadowConfiguration': {'$ne': None},
    'roiSnapshots.roi24h': {'$exists': False}
}))
print(f"Found {len(alerts_to_update)} shadow alerts to process.")

sol_price = 150.0
bulk_ops = []
updated_count = 0
skipped_count = 0

for idx, alert in enumerate(alerts_to_update):
    mint = alert.get('tokenMint')
    created_at = alert.get('createdAt')
    initial_mc = alert.get('marketcapAtAlert')
    
    if not mint or not created_at or not initial_mc or initial_mc < 500:
        skipped_count += 1
        continue
        
    target_time = created_at + datetime.timedelta(hours=24)
    
    trade = db['trades'].find_one(
        {'mint': mint, 'timestamp': {'$lte': target_time}},
        sort=[('timestamp', -1)]
    )
    
    if trade and trade.get('amountToken', 0) > 0:
        price_sol = trade['amountSol'] / trade['amountToken']
        marketcap_sol = price_sol * 1000000000
        hist_mc = marketcap_sol * sol_price
        
        roi = ((hist_mc - initial_mc) / initial_mc) * 100
        roi = min(10000.0, max(-100.0, roi))
        
        bulk_ops.append(
            pymongo.UpdateOne(
                {'_id': alert['_id']},
                {
                    '$set': {
                        'roiSnapshots.roi24h': roi,
                        'actualRoi': roi
                    }
                }
            )
        )
        updated_count += 1
    else:
        skipped_count += 1
        
    if len(bulk_ops) >= 500:
        db['alerts'].bulk_write(bulk_ops)
        bulk_ops = []

if bulk_ops:
    db['alerts'].bulk_write(bulk_ops)

print(f"Done! Successfully updated {updated_count} alerts with trade-based ROI. Skipped/unresolved: {skipped_count}.")
