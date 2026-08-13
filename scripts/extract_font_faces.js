const fs = require('fs');
const css = fs.readFileSync('/root/.gemini/antigravity-ide/brain/884834ba-0fcf-4111-990d-d2d872b6fead/.system_generated/steps/191/content.md', 'utf8');

const regex = /@font-face\s*{([^}]+)}/g;
let match;
while ((match = regex.exec(css)) !== null) {
  console.log('--- Font Face ---');
  console.log(match[1].trim().split(';').join(';\n'));
}
