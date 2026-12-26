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

// Windows can hold a freshly written file for a moment, so a failed write is retried
async function write(file, image) {
  const data = await image.toBuffer();
  for (let attempt = 1; ; attempt++) {
    try { return fs.writeFileSync(path.join(OUT, file), data); } catch (err) {
      if (attempt === 10) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

const doc = (w, h, body) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#fff"/>${body}</svg>`;
const save = (svg, file, width) => write(file, sharp(Buffer.from(svg)).resize(width).png({ palette: true, quality: 90, effort: 8 }));

// Google hero, 1032 x 812: the customer card in miniature, cut to its own outline. Everything outside the
// outline is transparent, so it sits cleanly on whatever background colour Google shows.
const HERO = { w: 1032, h: 812 };

function heroLayout(required) {
  const twoRows = required > 6;
  const frameW = twoRows ? 690 : 836;
  const frameH = twoRows ? 300 : 216;
  const ornW = frameW * (846 / 910); // proportions of the customer card
  return {
    frameW, frameH, ornW,
    ornH: (ornW * 786) / 1900,
    edge: (ornW * 14) / 1900,
    overlap: (ornW * 32.06) / 846,
    size: twoRows ? 96 : Math.min(142, Math.floor((frameW - 52 - 18 * (required - 1)) / required)),
    gap: twoRows ? 12 : 18,
  };
}

async function heroBase(required) {
  const L = heroLayout(required);
  const x = (HERO.w - L.frameW) / 2;
  const y = (HERO.h - L.frameH) / 2;
  const ox = (HERO.w - L.ornW) / 2;
  const S = 3; // supersampling keeps the cut edge smooth
  const W = HERO.w * S;
  const H = HERO.h * S;
  const art = doc(HERO.w, HERO.h,
    `<rect x="${x + L.edge / 2}" y="${y + L.edge / 2}" width="${L.frameW - L.edge}" height="${L.frameH - L.edge}" rx="26" fill="#fff" stroke="${INK}" stroke-width="${L.edge}"/>` +
    place('card-ornament-top.svg', ox, y + L.overlap - L.ornH, L.ornW, L.ornH) +
    place('card-ornament-bottom.svg', ox, y + L.frameH - L.overlap, L.ornW, L.ornH));
  const rgba = await sharp(Buffer.from(art), { density: 72 * S }).resize(W, H).ensureAlpha().raw().toBuffer();

  // Flood the white around the drawing; whatever it cannot reach belongs to the card.
  const outside = new Uint8Array(W * H);
  const stack = [0];
  outside[0] = 1;
  while (stack.length) {
    const p = stack.pop();
    const px = p % W;
    for (const q of [px > 0 ? p - 1 : -1, px < W - 1 ? p + 1 : -1, p - W, p + W]) {
      if (q < 0 || q >= W * H || outside[q] || rgba[q * 4 + 2] < 150) continue;
      outside[q] = 1;
      stack.push(q);
    }
  }
  for (let p = 0; p < W * H; p++) if (outside[p]) { rgba[p * 4] = 0xdc; rgba[p * 4 + 1] = 0x56; rgba[p * 4 + 2] = 0x2d; rgba[p * 4 + 3] = 0; }
  return sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).resize(HERO.w, HERO.h).png().toBuffer();
}

async function saveHero(base, stamps, required, file) {
  const L = heroLayout(required);
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${HERO.w}" height="${HERO.h}">${stampRows(stamps, required, { cx: HERO.w / 2, cy: HERO.h / 2, size: L.size, gap: L.gap, line: 5 })}</svg>`;
  await write(file, sharp(base).composite([{ input: Buffer.from(overlay) }]).png({ palette: true, quality: 92, effort: 7 }));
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
  const bases = { one: await heroBase(5), two: await heroBase(10) };
  for (let required = 2; required <= 12; required++) {
    for (let stamps = 0; stamps <= required; stamps++) {
      const name = `${stamps}-of-${required}`;
      await Promise.all([
        saveHero(required > 6 ? bases.two : bases.one, stamps, required, `hero-${name}.png`),
        save(strip(stamps, required), `strip-${name}@2x.png`, 750),
        save(strip(stamps, required), `strip-${name}.png`, 375),
      ]);
    }
  }
  console.log('Done:', fs.readdirSync(OUT).length, 'files');
})();
