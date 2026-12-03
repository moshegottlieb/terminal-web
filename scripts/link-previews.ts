// Writes one static HTML file per route with link-preview tags, plus the preview card images.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { crc32, deflateSync, inflateSync } from 'zlib';
import type { ContentPage, SiteInfo } from '../src/types';

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const TEMPLATE_MARKER = '<!-- link-preview -->';
const NON_PAGE_KEYS = ['menu', 'site'];

const CARD_WIDTH = 1200;
const CARD_HEIGHT = 630;
const ICON_SIZE = 384;
// Opaque icons are full-bleed, so they shrink to the content size of padded macOS icons
const OPAQUE_ICON_SIZE = Math.round(ICON_SIZE * 0.805);
const GLOW_COLOR = [255, 128, 0];
const GLOW_RADIUS = 250;

interface Image {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function main(): void {
  const hash = process.argv[2];
  if (!hash) throw new Error('usage: link-previews.ts <asset hash>');

  const content = JSON.parse(fs.readFileSync(path.join(ROOT, 'content/content.json'), 'utf8'));
  const site = content.site as SiteInfo | undefined;
  if (!site?.url || !site.name || !site.image) throw new Error('content.json: "site" needs url, name and image');

  const template = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
  if (!template.includes(TEMPLATE_MARKER)) throw new Error(`index.html: missing ${TEMPLATE_MARKER}`);

  const cardUrls = new Map<string, string>();
  const cardSources = new Map<string, string>();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-previews-'));
  let wroteHome = false;
  try {
    for (const [key, entry] of Object.entries(content)) {
      if (NON_PAGE_KEYS.includes(key)) continue;
      const page = entry as ContentPage;
      const route = page.route;
      if (!/^\/([\w-]+(\/[\w-]+)*)?$/.test(route)) throw new Error(`content.json: page "${key}" has an invalid route "${route}"`);
      if (!page.preview?.description) throw new Error(`content.json: page "${key}" has no preview.description`);

      const image = page.preview.image ?? site.image;
      let cardUrl = cardUrls.get(image);
      if (!cardUrl) {
        const name = path.basename(image, path.extname(image));
        const clash = cardSources.get(name);
        if (clash) throw new Error(`content.json: preview images "${clash}" and "${image}" share the card name "${name}"`);
        cardSources.set(name, image);
        const cardFile = path.join(DIST, hash, 'previews', `${name}.png`);
        fs.mkdirSync(path.dirname(cardFile), { recursive: true });
        fs.writeFileSync(cardFile, renderCard(path.join(ROOT, image), workDir));
        cardUrl = `${site.url}/${hash}/previews/${name}.png`;
        cardUrls.set(image, cardUrl);
      }

      const html = template.replace(TEMPLATE_MARKER, previewTags(site, page, `${site.url}${route}`, cardUrl));
      const file = path.join(DIST, route === '/' ? 'index.html' : `${route.slice(1)}.html`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, html);
      wroteHome ||= route === '/';
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  if (!wroteHome) throw new Error('content.json: no page has the route "/"');
}

function previewTags(site: SiteInfo, page: ContentPage, url: string, imageUrl: string): string {
  const description = page.preview.description;
  const meta: [string, string, string][] = [
    ['name', 'description', description],
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', site.name],
    ['property', 'og:url', url],
    ['property', 'og:title', page.preview.title ?? page.title],
    ['property', 'og:description', description],
    ['property', 'og:image', imageUrl],
    ['property', 'og:image:type', 'image/png'],
    ['property', 'og:image:width', String(CARD_WIDTH)],
    ['property', 'og:image:height', String(CARD_HEIGHT)],
    ['name', 'twitter:card', 'summary_large_image'],
  ];
  return [
    `<link rel="canonical" href="${escapeAttribute(url)}" />`,
    ...meta.map(([attribute, key, value]) => `<meta ${attribute}="${key}" content="${escapeAttribute(value)}" />`),
  ].join('\n  ');
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Icon centered on a CRT-style orange glow, matching the site's terminal theme
function renderCard(source: string, workDir: string): Buffer {
  const original = loadImage(source, null, workDir);
  if (original.width !== original.height) throw new Error(`${source}: preview image must be square`);
  const opaque = isOpaque(original);
  const icon = loadImage(source, opaque ? OPAQUE_ICON_SIZE : ICON_SIZE, workDir);
  if (opaque) roundCorners(icon);

  const rgb = new Uint8Array(CARD_WIDTH * CARD_HEIGHT * 3);
  const centerX = CARD_WIDTH / 2;
  const centerY = CARD_HEIGHT / 2;
  const left = Math.round(centerX - icon.width / 2);
  const top = Math.round(centerY - icon.height / 2);
  for (let y = 0; y < CARD_HEIGHT; y++) {
    const scanline = y % 3 === 2 ? 0.6 : 1;
    for (let x = 0; x < CARD_WIDTH; x++) {
      const distance = Math.hypot(x - centerX, y - centerY);
      const glow = 0.04 + 0.5 * Math.exp(-(distance * distance) / (2 * GLOW_RADIUS * GLOW_RADIUS));
      const out = (y * CARD_WIDTH + x) * 3;
      const iconX = x - left;
      const iconY = y - top;
      const inIcon = iconX >= 0 && iconY >= 0 && iconX < icon.width && iconY < icon.height;
      const pixel = inIcon ? (iconY * icon.width + iconX) * 4 : 0;
      const alpha = inIcon ? icon.rgba[pixel + 3] / 255 : 0;
      for (let channel = 0; channel < 3; channel++) {
        const background = GLOW_COLOR[channel] * glow * scanline;
        const value = inIcon ? icon.rgba[pixel + channel] * alpha + background * (1 - alpha) : background;
        rgb[out + channel] = Math.round(value);
      }
    }
  }
  return encodePng(CARD_WIDTH, CARD_HEIGHT, rgb);
}

// Uses macOS sips to decode any image format and resample it
function loadImage(source: string, size: number | null, workDir: string): Image {
  const converted = path.join(workDir, 'image.png');
  const resize = size ? ['-z', String(size), String(size)] : [];
  execFileSync('sips', ['-s', 'format', 'png', ...resize, source, '--out', converted], { stdio: ['ignore', 'ignore', 'inherit'] });
  return decodePng(fs.readFileSync(converted), source);
}

function isOpaque(image: Image): boolean {
  for (let i = 3; i < image.rgba.length; i += 4) {
    if (image.rgba[i] !== 255) return false;
  }
  return true;
}

// iOS-style corner radius with a one-pixel antialiased edge
function roundCorners(image: Image): void {
  const half = image.width / 2;
  const radius = image.width * 0.2237;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const dx = Math.max(Math.abs(x + 0.5 - half) - (half - radius), 0);
      const dy = Math.max(Math.abs(y + 0.5 - half) - (half - radius), 0);
      const coverage = Math.min(Math.max(radius - Math.hypot(dx, dy) + 0.5, 0), 1);
      const alpha = (y * image.width + x) * 4 + 3;
      image.rgba[alpha] = Math.round(image.rgba[alpha] * coverage);
    }
  }
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// Decodes the non-interlaced 8 and 16 bit PNGs that sips writes, to 8-bit RGBA
function decodePng(file: Buffer, source: string): Image {
  if (!file.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error(`${source}: not a PNG`);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let transparency: Buffer | null = null;
  const data: Buffer[] = [];
  for (let pos = 8; pos < file.length;) {
    const length = file.readUInt32BE(pos);
    const type = file.toString('latin1', pos + 4, pos + 8);
    const body = file.subarray(pos + 8, pos + 8 + length);
    pos += 12 + length;
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8];
      colorType = body[9];
      interlace = body[12];
    } else if (type === 'PLTE') {
      palette = body;
    } else if (type === 'tRNS') {
      transparency = body;
    } else if (type === 'IDAT') {
      data.push(body);
    } else if (type === 'IEND') {
      break;
    }
  }

  const channels = PNG_CHANNELS[colorType];
  const supported = channels !== undefined && interlace === 0
    && (colorType === 3 ? bitDepth === 8 && palette !== null : bitDepth === 8 || bitDepth === 16)
    && (transparency === null || colorType === 3);
  if (!supported) throw new Error(`${source}: unsupported PNG (color type ${colorType}, bit depth ${bitDepth}, interlace ${interlace})`);

  const bytesPerPixel = (channels * bitDepth) / 8;
  const stride = width * bytesPerPixel;
  const filtered = inflateSync(Buffer.concat(data));
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = filtered[y * (stride + 1)];
    const input = y * (stride + 1) + 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= bytesPerPixel ? pixels[row + x - bytesPerPixel] : 0;
      const up = y > 0 ? pixels[row - stride + x] : 0;
      const upLeft = x >= bytesPerPixel && y > 0 ? pixels[row - stride + x - bytesPerPixel] : 0;
      const value = filtered[input + x];
      switch (filter) {
        case 0: pixels[row + x] = value; break;
        case 1: pixels[row + x] = value + left; break;
        case 2: pixels[row + x] = value + up; break;
        case 3: pixels[row + x] = value + ((left + up) >> 1); break;
        case 4: pixels[row + x] = value + paeth(left, up, upLeft); break;
        default: throw new Error(`${source}: bad PNG filter ${filter}`);
      }
    }
  }

  const sampleBytes = bitDepth / 8;
  const sample = (index: number): number => pixels[index * sampleBytes];
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const s = p * channels;
    const out = p * 4;
    if (colorType === 3 && palette) {
      const index = pixels[p];
      rgba.set(palette.subarray(index * 3, index * 3 + 3), out);
      rgba[out + 3] = transparency && index < transparency.length ? transparency[index] : 255;
    } else if (colorType === 0 || colorType === 4) {
      rgba.fill(sample(s), out, out + 3);
      rgba[out + 3] = colorType === 4 ? sample(s + 1) : 255;
    } else {
      rgba[out] = sample(s);
      rgba[out + 1] = sample(s + 1);
      rgba[out + 2] = sample(s + 2);
      rgba[out + 3] = colorType === 6 ? sample(s + 3) : 255;
    }
  }
  return { width, height, rgba };
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  if (toLeft <= toUp && toLeft <= toUpLeft) return left;
  return toUp <= toUpLeft ? up : upLeft;
}

// 8-bit RGB with the Sub filter, which suits the card's horizontal gradients
function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  const stride = width * 3;
  const filtered = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const output = y * (stride + 1);
    const row = y * stride;
    filtered[output] = 1;
    for (let x = 0; x < stride; x++) {
      filtered[output + 1 + x] = rgb[row + x] - (x >= 3 ? rgb[row + x - 3] : 0);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(filtered, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(type: string, body: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + body.length);
  chunk.writeUInt32BE(body.length, 0);
  chunk.write(type, 4, 'latin1');
  body.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + body.length)), 8 + body.length);
  return chunk;
}

main();
