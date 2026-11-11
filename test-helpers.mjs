// Shared fixtures for the tests, so they do not depend on whatever happens to
// be sitting in ./slides.
import fs from 'node:fs';
import path from 'node:path';

// A real 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** Write `count` numbered slide images into `dir`. */
export function writeSlides(dir, count) {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= count; i++) {
    fs.writeFileSync(path.join(dir, `${String(i).padStart(3, '0')}.png`), PNG);
  }
  return count;
}

/** Build a valid multi-page PDF, one label per page. */
export function makeDeckPdf(labels) {
  const n = labels.length;
  const obj = {};
  obj[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  obj[2] = `<< /Type /Pages /Kids [${labels.map((_, i) => `${3 + 2 * i} 0 R`).join(' ')}] /Count ${n} >>`;
  labels.forEach((label, i) => {
    obj[3 + 2 * i] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${3 + 2 * n} 0 R >> >> /Contents ${4 + 2 * i} 0 R >>`;
    const text = `BT /F1 36 Tf 72 650 Td (${label}) Tj ET`;
    obj[4 + 2 * i] = `<< /Length ${text.length} >>\nstream\n${text}\nendstream`;
  });
  obj[3 + 2 * n] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

  const max = 3 + 2 * n;
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 1; i <= max; i++) {
    offsets[i] = Buffer.byteLength(out, 'latin1');
    out += `${i} 0 obj\n${obj[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${max + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
