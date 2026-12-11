const fs = require('node:fs');
const path = require('node:path');

const distDirectory = path.resolve(__dirname, '..', 'dist');
const htmlPath = path.join(distDirectory, 'index.html');
if (!fs.existsSync(htmlPath)) {
  throw new Error('Production index.html is missing; run the frontend build first.');
}

const html = fs.readFileSync(htmlPath, 'utf8');
const assetReferences = [...html.matchAll(/\b(?:src|href)=["']([^"']+\.(?:js|css))(?:\?[^"']*)?["']/g)]
  .map((match) => match[1]);
if (assetReferences.length < 2) {
  throw new Error('The built page must reference its JavaScript and stylesheet assets.');
}

for (const reference of assetReferences) {
  if (/^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(reference)) {
    throw new Error(`Electron assets must use relative file://-safe URLs, got: ${reference}`);
  }
  const targetPath = path.resolve(distDirectory, reference);
  const relativeTarget = path.relative(distDirectory, targetPath);
  if (!relativeTarget || relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) {
    throw new Error(`Built asset escapes the dist directory: ${reference}`);
  }
  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
    throw new Error(`Built asset does not exist: ${reference}`);
  }
}

console.log(`Verified ${assetReferences.length} local Electron assets in dist/index.html.`);
