const db = connect('mongodb://127.0.0.1:27017/master_pump');

// We are looking for DecisionTraces with roi24h between 20 and 300
const matchStage = {
    $match: {
        roi24h: { $gt: 20, $lte: 300 }
    }
};

// We want to join with Tokens collection to get the initial metrics
const lookupStage = {
    $lookup: {
        from: "tokens",
        localField: "token",
        foreignField: "mint",
        as: "tokenData"
    }
};

const unwindStage = {
    $unwind: {
        path: "$tokenData",
        preserveNullAndEmptyArrays: false
    }
};

const projectStage = {
    $project: {
        roi24h: 1,
        maxObservedRoi24h: 1,
        timeToPeakMs: 1,
        "tokenData.liquidity": 1,
        "tokenData.buyVelocity": 1,
        "tokenData.riskScore": 1,
        "tokenData.alphaScore": 1,
        "tokenData.marketcap": 1,
        "tokenData.riskBreakdown": 1,
        "tokenData.createdAt": 1
    }
};

const pipeline = [
    matchStage,
    lookupStage,
    unwindStage,
    projectStage
];

const results = db.decisiontraces.aggregate(pipeline).toArray();

let count = results.length;
if (count === 0) {
    print("No data found");
    quit();
}

let avgRoi = 0, avgPeakRoi = 0, avgTtp = 0;
let avgLiq = 0, avgVel = 0, avgRisk = 0;
let liqRanges = { zero: 0, low_under_10k: 0, mid_10k_50k: 0, high_over_50k: 0 };
let velRanges = { low_under_10: 0, mid_10_50: 0, high_over_50: 0 };
let ttpRanges = { under_5m: 0, under_30m: 0, under_4h: 0, over_4h: 0 };

results.forEach(r => {
    avgRoi += r.roi24h || 0;
    avgPeakRoi += r.maxObservedRoi24h || 0;
    avgTtp += r.timeToPeakMs || 0;
    
    let liq = r.tokenData.liquidity || 0;
    avgLiq += liq;
    if (liq === 0) liqRanges.zero++;
    else if (liq < 10000) liqRanges.low_under_10k++;
    else if (liq < 50000) liqRanges.mid_10k_50k++;
    else liqRanges.high_over_50k++;
    
    let vel = r.tokenData.buyVelocity || 0;
    avgVel += vel;
    if (vel < 10) velRanges.low_under_10++;
    else if (vel < 50) velRanges.mid_10_50++;
    else velRanges.high_over_50++;
    
    let ttp = r.timeToPeakMs || 0;
    if (ttp < 5 * 60 * 1000) ttpRanges.under_5m++;
    else if (ttp < 30 * 60 * 1000) ttpRanges.under_30m++;
    else if (ttp < 4 * 60 * 60 * 1000) ttpRanges.under_4h++;
    else ttpRanges.over_4h++;
    
    avgRisk += r.tokenData.riskScore || 0;
});

avgRoi /= count;
avgPeakRoi /= count;
avgTtp /= count;
avgLiq /= count;
avgVel /= count;
avgRisk /= count;

printjson({
    totalCount: count,
    avgRoi: avgRoi,
    avgPeakRoi: avgPeakRoi,
    avgTtpMinutes: avgTtp / 1000 / 60,
    avgLiquidity: avgLiq,
    avgVelocity: avgVel,
    avgRiskScore: avgRisk,
    liquidityRanges: liqRanges,
    velocityRanges: velRanges,
    timeToPeakRanges: ttpRanges
});
