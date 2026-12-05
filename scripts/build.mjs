// Builds the static site into dist/. Run with `npm run build`.
// Pages are plain HTML strings from pages.mjs; the game script and the one
// stylesheet go through esbuild (minified). System fonts only, so no font files.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { home, library, notFound, play } from './pages.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const assets = join(dist, 'assets');

const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);

async function js(entry, out) {
  const r = await esbuild.build({
    entryPoints: [join(root, entry)],
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2020', 'safari14'],
    write: false,
    legalComments: 'none',
  });
  const code = r.outputFiles[0].text;
  await writeFile(join(assets, out), code);
  return hash(code);
}

async function css(file, out) {
  const src = await readFile(join(root, file), 'utf8');
  const r = await esbuild.transform(src, { loader: 'css', minify: true, target: ['safari14', 'chrome90'] });
  await writeFile(join(assets, out), r.code);
  return hash(r.code);
}

async function page(route, html) {
  const dir = join(dist, route);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.html'), html);
}

await rm(dist, { recursive: true, force: true });
await mkdir(assets, { recursive: true });

const v = {
  'game.js': await js('src/game/main.ts', 'game.js'),
  'library.js': await js('src/library/main.ts', 'library.js'),
  'style.css': await css('src/style.css', 'style.css'),
};

// Cache-bust each asset with its content hash.
const stamp = (html) => html.replace(/\/assets\/(game\.js|library\.js|style\.css)"/g, (_, f) => `/assets/${f}?v=${v[f]}"`);

const bank = JSON.parse(await readFile(join(root, 'src/words/en.json'), 'utf8'));
await page('', stamp(home(bank)));
await page('play', stamp(play()));
await page('library', stamp(library(bank)));
await writeFile(join(dist, '404.html'), stamp(notFound()));

// Cloudflare Pages / Netlify style headers: hashed assets cache long, HTML stays fresh.
await writeFile(join(dist, '_headers'), `/assets/*
  Cache-Control: public, max-age=31536000, immutable
/*
  X-Content-Type-Options: nosniff
  X-Robots-Tag: noindex, nofollow
  Referrer-Policy: strict-origin-when-cross-origin
`);

console.log('Built dist/:', Object.entries(v).map(([k, h]) => `${k}@${h}`).join(' '));
