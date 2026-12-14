// Usage: node tests/render.js <model.json> <out.html> <out.md>
// Renders a document model with the same core the editor uses (for the round-trip tests).
const fs = require('fs');
const path = require('path');
const MC = require('../static/core.js');
const [model, outHtml, outMd, fixtureAssets] = process.argv.slice(2);
const tpl = fs.readFileSync(path.join(__dirname, '..', 'templates', 'base.html'), 'utf8');
const css = tpl.slice(tpl.indexOf('<style>') + '<style>\n'.length, tpl.indexOf('</style>'));
const doc = JSON.parse(fs.readFileSync(model, 'utf8'));
const assets = fixtureAssets || path.join(__dirname, '..', '..', 'guide-assets');
const manualCss = doc.layout === 'manual' && fs.readFileSync(path.join(assets, 'demolab.css'), 'utf8') +
  '\n' + fs.readFileSync(path.join(__dirname, '..', 'templates', 'manual-components.css'), 'utf8');
const mapScript = doc.layout === 'manual' && fs.readFileSync(path.join(assets, 'live-map.js'), 'utf8').replace(/\r\n/g, '\n');
fs.writeFileSync(outHtml, MC.renderPage(doc, manualCss || css, { mapScript }));
fs.writeFileSync(outMd, MC.renderMarkdown(doc));
