#!/usr/bin/env node
// Import a slide deck (PDF or a folder of images) into ./slides as page images.
//
//   npm run import-slides -- "C:\path\to\deck.pdf"
//   npm run import-slides -- "C:\path\to\deck.pdf" --scale=3
//
// Get the PDF from Google Slides: File > Download > PDF Document (.pdf)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'slides');

const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith('-'));
const scaleArg = args.find((a) => a.startsWith('--scale='));
const scale = scaleArg ? Number(scaleArg.split('=')[1]) : 2;

if (!input) {
  console.error('usage: npm run import-slides -- <deck.pdf> [--scale=2]');
  process.exit(1);
}
if (!fs.existsSync(input)) {
  console.error(`No such file: ${input}`);
  process.exit(1);
}

let pdf;
try {
  ({ pdf } = await import('pdf-to-img'));
} catch {
  console.error('pdf-to-img is not installed. Run:  npm install');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
for (const f of fs.readdirSync(outDir)) {
  if (/^\d+\.(png|jpe?g|webp)$/i.test(f)) fs.rmSync(path.join(outDir, f));
}

console.log(`Rendering ${path.basename(input)} at ${scale}x…`);
const doc = await pdf(input, { scale });

let n = 0;
for await (const page of doc) {
  n += 1;
  const name = String(n).padStart(3, '0') + '.png';
  fs.writeFileSync(path.join(outDir, name), page);
}

console.log(`Done — ${n} slides written to ./slides`);
console.log('Restart (or keep) the server; it picks up new slides automatically.');
