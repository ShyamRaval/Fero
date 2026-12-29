/* Copies only static web assets into dist/ for Tauri bundling (excludes .git, src-tauri, scripts, .py) */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

const ITEMS = [
  'index.html',
  'manifest.webmanifest',
  'sw.js',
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
    throw new Error(`Missing required web asset: ${item}`);
  }
  fs.cpSync(src, dst, { recursive: true });
}

console.log(`Prepared clean Fero web bundle at ${dist} (${ITEMS.length} entries).`);
