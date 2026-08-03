import pymongo

client = pymongo.MongoClient('mongodb://127.0.0.1:27017/')
db = client['master_pump']

print("Loading traces...")
traces = list(db['decisiontraces'].find({'roi24h': {'$ne': None}}, {'token': 1, 'roi24h': 1}))
trace_map = {t['token']: t['roi24h'] for t in traces if 'token' in t}
print(f"Loaded {len(trace_map)} traces.")

print("Finding shadow alerts...")
alerts_to_update = list(db['alerts'].find({
    'isShadow': True,
    'shadowConfiguration': {'$ne': None}
}))
print(f"Found {len(alerts_to_update)} shadow alerts.")

updated_count = 0
bulk_ops = []
for alert in alerts_to_update:
    mint = alert.get('tokenMint')
    if mint in trace_map:
        roi = min(10000.0, max(-100.0, trace_map[mint]))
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

if bulk_ops:
    print(f"Executing bulk write for {len(bulk_ops)} updates...")
    res = db['alerts'].bulk_write(bulk_ops)
    print(f"Bulk write results: matched={res.matched_count}, modified={res.modified_count}")
else:
    print("No updates to execute.")
