const { MongoClient } = require('mongodb');
const fs = require('fs');

const url = 'mongodb://127.0.0.1:27017';
const dbName = 'master_pump';

async function run() {
  const client = new MongoClient(url);
  try {
    await client.connect();
    console.log("Connected to MongoDB.");
    const db = client.db(dbName);

    console.log("Fetching traces with ROI range (Max 1000)...");
    const traces = await db.collection('decisiontraces')
        .find({ roi24h: { $gte: -100, $lte: 10000 } })
        .project({ roi24h: 1, token: 1 })
        .limit(1000)
        .toArray();
    console.log(`Loaded ${traces.length} traces.`);

    console.log("Fetching corresponding tokens...");
    const mints = [...new Set(traces.map(t => t.token))];
    const tokens = await db.collection('tokens')
        .find({ mint: { $in: mints } })
        .project({ mint: 1, liquidity: 1, marketcap: 1, holders: 1, buyVelocity: 1, smartWallets: 1 })
        .toArray();
    console.log(`Loaded ${tokens.length} tokens.`);

    const tokenMap = {};
    for (const t of tokens) {
      tokenMap[t.mint] = t;
    }

    const records = [];
    let survivorCount = 0;

    for (const r of traces) {
      const t = tokenMap[r.token];
      if (!t) continue;

      const liq = t.liquidity || 0;
      const mc = t.marketcap || 1;
      const holders = t.holders || 1;
      const vel = t.buyVelocity || 0;
      const smart = t.smartWallets ? t.smartWallets.length : 0;
      const isSurvivor = r.roi24h >= 20 ? 1 : 0;

      if (isSurvivor) survivorCount++;

      records.push({
        roi24h: r.roi24h,
        isSurvivor,
        liqToMc: liq / mc,
        velToHolders: vel / holders,
        smartRatio: smart / holders,
        liqToHolders: liq / holders,
        velToLiq: vel / (liq / 1000 || 1),
        smartToVel: smart / (vel || 1),
        liquidity: liq,
        marketcap: mc,
        buyVelocity: vel
      });
    }

    console.log(`Global Survivor Rate: ${((survivorCount / records.length) * 100).toFixed(2)}% (${survivorCount}/${records.length})`);

    let reportMarkdown = `# Deep Feature Analysis Results\n\nTotal Tokens Analizados: ${records.length}\nSupervivientes Globales: ${survivorCount} (${((survivorCount / records.length) * 100).toFixed(2)}%)\n\n`;

    function analyzeFeature(featureName, buckets) {
      const title = `\n### Análisis: ${featureName}`;
      console.log(title);
      reportMarkdown += title + `\n| Rango (Quantil) | Supervivencia (%) | ROI Promedio (%) |\n|---|---|---|\n`;
      
      const sorted = [...records].sort((a, b) => a[featureName] - b[featureName]);
      const bucketSize = Math.floor(sorted.length / buckets);
      
      for (let i = 0; i < buckets; i++) {
        const slice = sorted.slice(i * bucketSize, i === buckets - 1 ? sorted.length : (i + 1) * bucketSize);
        if (slice.length === 0) continue;
        
        const min = slice[0][featureName];
        const max = slice[slice.length - 1][featureName];
        
        let survived = 0;
        let totalRoi = 0;
        for (const s of slice) {
          if (s.isSurvivor) survived++;
          totalRoi += s.roi24h;
        }
        
        const winRate = (survived / slice.length) * 100;
        const avgRoi = totalRoi / slice.length;
        
        const line = `Q${i+1} [${min.toFixed(4)} a ${max.toFixed(4)}] | ${winRate.toFixed(2)}% | ${avgRoi.toFixed(2)}%`;
        console.log(line);
        reportMarkdown += `| ${line} |\n`;
      }
    }

    analyzeFeature('liqToMc', 5);
    analyzeFeature('velToHolders', 5);
    analyzeFeature('smartRatio', 5);
    analyzeFeature('liqToHolders', 5);
    analyzeFeature('velToLiq', 5);
    analyzeFeature('smartToVel', 5);

    const crossTitle = "\n### Interacciones Cruzadas Estratégicas";
    console.log(crossTitle);
    reportMarkdown += crossTitle + "\n\n";

    function analyzeCross(name, filterFn) {
        const set = records.filter(filterFn);
        const surv = set.filter(r => r.isSurvivor).length;
        const wr = ((surv / (set.length||1)) * 100).toFixed(2);
        const res = `- **${name}**: ${wr}% Win Rate (${surv}/${set.length} tokens)`;
        console.log(res);
        reportMarkdown += res + "\n";
    }

    analyzeCross('High LiqToMc (>0.5) & High SmartRatio (>0.05)', r => r.liqToMc > 0.5 && r.smartRatio > 0.05);
    analyzeCross('Organic Strong (LiqToMc >0.8, VelToHolders <0.1, Vel >=0.2)', r => r.liqToMc > 0.8 && r.velToHolders < 0.1 && r.buyVelocity >= 0.2);
    analyzeCross('Low Velocity / High Smart Ratio (VelToHolders <0.05, SmartRatio >0.1)', r => r.velToHolders < 0.05 && r.smartRatio > 0.1);

    fs.writeFileSync('/root/.gemini/antigravity-ide/brain/4c67ff72-c89e-4b40-b3ef-9c9d25337cb0/deep_analysis_results.md', reportMarkdown);
    console.log("Report generated at artifacts/deep_analysis_results.md");

  } catch (err) {
    console.error("Error:", err);
  } finally {
    await client.close();
  }
}

run();
