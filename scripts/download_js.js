const fs = require('fs');
const https = require('https');
const path = require('path');

const content = fs.readFileSync('/root/.gemini/antigravity-ide/brain/884834ba-0fcf-4111-990d-d2d872b6fead/.system_generated/steps/185/content.md', 'utf8');

const regex = /href="(\/assets\/[^"]+\.js)"/g;
let match;
const urls = new Set();
while ((match = regex.exec(content)) !== null) {
  urls.add(match[1]);
}

const outDir = '/root/workspace/master_pump/fomo_js';
if (!fs.existsSync(outDir)) {
  fs.mkdirSync(outDir);
}

const promises = Array.from(urls).map(url => {
  return new Promise((resolve, reject) => {
    const fullUrl = 'https://fomo.family' + url;
    const dest = path.join(outDir, path.basename(url));
    https.get(fullUrl, (res) => {
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => {
        file.close(resolve);
      });
    }).on('error', reject);
  });
});

Promise.all(promises).then(() => {
  console.log('Downloaded all JS files to', outDir);
}).catch(console.error);
