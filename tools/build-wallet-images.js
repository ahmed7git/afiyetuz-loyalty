'use strict';
/*
 * Rebuilds public/assets/wallet-art: the stamp images shown inside Google and Apple Wallet.
 * Only needed when the artwork changes. Run it with sharp available:
 *   npm install --no-save sharp && node tools/build-wallet-images.js
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const ASSETS = path.join(__dirname, '..', 'public', 'assets');
const OUT = path.join(ASSETS, 'wallet-art');
const INK = '#DC562D';
const read = (f) => fs.readFileSync(path.join(ASSETS, f), 'utf8');
const dish = `data:image/png;base64,${fs.readFileSync(path.join(ASSETS, 'stamp-dish.png')).toString('base64')}`;

// Nested <svg> keeps the ornament's own viewBox; ids are made unique per use.
let uid = 0;
function place(file, x, y, w, h, attrs = '') {
  const id = `c${uid++}`;
  const src = read(file).replace(/id="(c|clip_1)"/g, `id="${id}"`).replace(/url\(#(c|clip_1)\)/g, `url(#${id})`);
  return src.replace(/<svg([^>]*?)width="[\d.]+" height="[\d.]+"/, `<svg$1 x="${x}" y="${y}" width="${w}" height="${h}" ${attrs}`);
}

function stampRows(stamps, required, { cx, cy, size, gap, line }) {
  const cols = required <= 6 ? required : Math.ceil(required / 2);
  const rows = Math.ceil(required / cols);
  let out = '';
  for (let i = 0; i < required; i++) {
    const x = cx + ((cols - 1) / 2 - (i % cols)) * (size + gap); // right to left
    const y = cy + (Math.floor(i / cols) - (rows - 1) / 2) * (size + gap);
    const r = size / 2 - line / 2;
    if (i < stamps) {
      const d = size * 0.98;
      out += `<circle cx="${x}" cy="${y}" r="${r}" fill="#fff"/><image href="${dish}" x="${x - d / 2}" y="${y - d / 2}" width="${d}" height="${d}"/>`;
      out += `<circle cx="${x}" cy="${y}" r="${r}" fill="none" stroke="${INK}" stroke-width="${line}"/>`;
    } else {
      const dash = (2 * Math.PI * r) / 28;
      out += `<circle cx="${x}" cy="${y}" r="${r}" fill="#fff" stroke="${INK}" stroke-width="${line}" stroke-dasharray="${dash * 0.58} ${dash * 0.42}"/>`;
      out += `<text x="${x}" y="${y + size * 0.12}" font-family="Segoe UI, Arial, sans-serif" font-weight="600" font-size="${size * 0.34}" fill="${INK}" text-anchor="middle">${i + 1}</text>`;
    }
  }
  return out;
}

const doc = (w, h, body) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fff"/>${body}</svg>`;
const save = (svg, file, width) => sharp(Buffer.from(svg)).resize(width).png({ palette: true, quality: 90, effort: 8 }).toFile(path.join(OUT, file));

// Google hero, 1032 x 812: the logo's two ornaments with the stamps between them.
function hero(stamps, required) {
  const twoRows = required > 6;
  const size = twoRows ? 132 : Math.min(172, Math.floor((984 - 20 * (required - 1)) / required));
  const w = twoRows ? 590 : 690;
  const h = (w * 786) / 1900;
  return doc(1032, 812,
    place('card-ornament-top.svg', (1032 - w) / 2, 24, w, h) +
    place('card-ornament-bottom.svg', (1032 - w) / 2, 812 - 24 - h, w, h) +
    stampRows(stamps, required, { cx: 516, cy: 406, size, gap: twoRows ? 18 : 20, line: 6 }));
}

// Apple strip, 750 x 246: stamps only; the pass has no room for the full ornament.
function strip(stamps, required) {
  const twoRows = required > 6;
  const size = twoRows ? 104 : Math.min(128, Math.floor((710 - 14 * (required - 1)) / required));
  return doc(750, 246, stampRows(stamps, required, { cx: 375, cy: 123, size, gap: 14, line: 4.5 }));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  // Google masks the logo to a circle, so it stays well inside the square.
  const lh = 500;
  const lw = (lh * 1964.3) / 2635.8;
  await save(doc(660, 660, place('logo.svg', (660 - lw) / 2, (660 - lh) / 2, lw, lh)), 'google-logo.png', 660);
  for (let required = 2; required <= 12; required++) {
    for (let stamps = 0; stamps <= required; stamps++) {
      const name = `${stamps}-of-${required}`;
      await Promise.all([
        save(hero(stamps, required), `hero-${name}.png`, 1032),
        save(strip(stamps, required), `strip-${name}@2x.png`, 750),
        save(strip(stamps, required), `strip-${name}.png`, 375),
      ]);
    }
  }
  console.log('Done:', fs.readdirSync(OUT).length, 'files');
})();
