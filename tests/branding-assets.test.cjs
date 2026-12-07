'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { createHash } = require('node:crypto');

const directory = 'assets/branding/';
const master = 'paperplane-outline.webp';
const icons = [16, 32, 180].map((size) => ({ size, file: `paperplane-outline-${size}.png` }));
const dashboards = ['index.html', 'dashboard/index.html'];
const previews = ['preview/index.html', 'preview/snapshot-loader.html'];

test('the canonical artwork and its icon derivatives match the recorded files', () => {
  const fingerprints = {
    [master]: '2110cd0aadd4cbe95a5703b6a5085b8d2b09e24f6ab641bd55880f2294f50517',
    'paperplane-outline-16.png': 'beacb75042e5db83db002b75eb7baa551c68b4943ccc7f24646bed4dd936acfd',
    'paperplane-outline-32.png': 'd208d1a70cd7accd487a1f66b99c55ee6cfd22d813ca926ce7912864f3a48c4c',
    'paperplane-outline-180.png':
      '1fbd7c3fa1c4d0a9ddd5e8cc911ff683897c8eb43f3bfeded15294b1a8803d4c',
  };
  for (const [file, expected] of Object.entries(fingerprints)) {
    assert.equal(
      createHash('sha256')
        .update(readFileSync(directory + file))
        .digest('hex'),
      expected,
      file,
    );
  }
});

test('all dashboard and preview entry points load the canonical branding', () => {
  for (const page of [...dashboards, ...previews]) {
    const html = readFileSync(page, 'utf8');
    const size = page === 'preview/snapshot-loader.html' ? 38 : 18;
    assert.ok(
      html.includes(
        `<img class="brand-logo" src="${directory}${master}" width="${size}" height="${size}" alt="">`,
      ),
      page,
    );
    const references = [...html.matchAll(/(?:href|src)="assets\/branding\/([^"]+)"/g)].map(
      ([, file]) => file,
    );
    assert.deepEqual(references, [...icons.map(({ file }) => file), master], page);
    for (const { size, file } of icons) {
      const rel = size === 180 ? 'apple-touch-icon' : 'icon';
      const type = size === 180 ? '' : ' type="image/png"';
      assert.ok(
        html.includes(
          `<link rel="${rel}"${type} sizes="${size}x${size}" href="${directory}${file}">`,
        ),
        page,
      );
    }
    assert.match(html, /<title>Spatchin v0\.9<\/title>/, page);
  }
});

test('branding assets and the existing Pages allowlist agree on the four icon files', () => {
  const assets = [master, ...icons.map(({ file }) => file)].sort();
  assert.deepEqual(readdirSync(directory).sort(), assets);
  const { files } = JSON.parse(readFileSync('config/pages-publication-allowlist.json', 'utf8'));
  assert.deepEqual(
    files.filter((file) => file.startsWith(directory)).sort(),
    assets.map((file) => directory + file),
  );
  const original = readFileSync(directory + master);
  assert.equal(original.toString('ascii', 0, 4), 'RIFF');
  assert.equal(original.toString('ascii', 8, 12), 'WEBP');
  for (const { size, file } of icons) {
    const png = readFileSync(directory + file);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', file);
    assert.equal(png.toString('ascii', 12, 16), 'IHDR', file);
    assert.equal(png.readUInt32BE(16), size, file);
    assert.equal(png.readUInt32BE(20), size, file);
  }
});

test('dashboard wordmark preserves desktop and narrow letter spacing', () => {
  const css = readFileSync('charcoal-dashboard.css', 'utf8');
  assert.match(
    css,
    /\.brand\s+h1\s*,\s*\.brand-wordmark\s*\{\s*letter-spacing\s*:\s*0?\.0325em\s*;?\s*\}/,
  );
  assert.match(
    css,
    /\.brand\s+h1\s*,\s*\.brand-wordmark\s*\{\s*letter-spacing\s*:\s*0?\.0175em\s*;?\s*\}/,
  );
});
