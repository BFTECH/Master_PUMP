const fs = require('fs');
const content = fs.readFileSync('/root/.gemini/antigravity-ide/brain/884834ba-0fcf-4111-990d-d2d872b6fead/.system_generated/steps/191/content.md', 'utf8');

const regex = /url\(([^)]+)\)/g;
let match;
const urls = new Set();
while ((match = regex.exec(content)) !== null) {
  if (match[1].includes('.woff') || match[1].includes('.ttf')) {
    urls.add(match[1].replace(/['"]/g, ''));
  }
}
console.log('Font URLs found:', Array.from(urls));
