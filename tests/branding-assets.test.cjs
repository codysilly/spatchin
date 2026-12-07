'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { createHash } = require('node:crypto');

const directory = 'assets/branding/';
const master = 'paperplane-blue-glow.webp';
const icons = [16, 32, 180].map((size) => ({ size, file: `paperplane-blue-glow-${size}.png` }));
const dashboards = ['index.html', 'dashboard/index.html'];
const previews = ['preview/index.html', 'preview/snapshot-loader.html'];

test('the canonical artwork and its icon derivatives match the recorded files', () => {
  const fingerprints = {
    [master]: '6117771f432b3edb4436388bf022b0008670c290f55de59aa3354e85192048f4',
    'paperplane-blue-glow-16.png':
      'f23e73a35aa398d15f3040562cad2555781b63766104069baa3edf32defd3730',
    'paperplane-blue-glow-32.png':
      'd8aa12f26f569c8f9f777bd67dbf5dd4f349ec52d0a621250de4f9659aeaf6c5',
    'paperplane-blue-glow-180.png':
      '810955163538718b2319e0db64f7b4e53131b31ec1c0fbaaeac309f74ebf2ffa',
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
