const db = connect('mongodb://127.0.0.1:27017/master_pump');

const pipeline = [
    { $match: { roi24h: { $gt: 20, $lte: 300 } } },
    { $lookup: { from: "tokens", localField: "token", foreignField: "mint", as: "tokenData" } },
    { $unwind: { path: "$tokenData", preserveNullAndEmptyArrays: false } },
    { $project: {
        roi24h: 1,
        "tokenData.liquidity": 1,
        "tokenData.buyVelocity": 1,
        "tokenData.marketcap": 1
    }}
];

const results = db.decisiontraces.aggregate(pipeline).toArray();

// Base count is ~1776. We want to find filters that reduce this to ~340.
function testFilters(minLiq, minVel, maxVel, minMc, maxMc) {
    let count = 0;
    results.forEach(r => {
        let liq = r.tokenData.liquidity || 0;
        let vel = r.tokenData.buyVelocity || 0;
        let mc = r.tokenData.marketcap || 0;
        
        if (liq >= minLiq && vel >= minVel && vel <= maxVel && mc >= minMc && mc <= maxMc) {
            count++;
        }
    });
    return count;
}

print("Testing filter combinations to target ~340 tokens (20/day):");
print("Filter 1 (Liq > 5k, Vel 0.2-2.0, MC 2k-15k): " + testFilters(5000, 0.2, 2.0, 2000, 15000));
print("Filter 2 (Liq > 10k, Vel 0.3-1.5, MC 3k-12k): " + testFilters(10000, 0.3, 1.5, 3000, 12000));
print("Filter 3 (Liq > 15k, Vel 0.5-2.0, MC 4k-20k): " + testFilters(15000, 0.5, 2.0, 4000, 20000));
print("Filter 4 (Liq > 8k, Vel 0.1-1.0, MC 2k-10k): " + testFilters(8000, 0.1, 1.0, 2000, 10000));
print("Filter 5 (Liq > 12k, Vel 0.2-1.2, MC 5k-15k): " + testFilters(12000, 0.2, 1.2, 5000, 15000));

