/* Copies only Fero's static UI assets into dist/ for Tauri bundling & guest browser serving */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

const ITEMS = [
  'index.html',
  'css',
  'js',
  'icons',
];

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

for (const item of ITEMS) {
  const src = path.join(root, item);
  const dst = path.join(dist, item);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required asset: ${item}`);
  }
  fs.cpSync(src, dst, { recursive: true });
}

console.log(`Prepared clean Fero v2 native UI bundle at ${dist} (${ITEMS.length} entries).`);
