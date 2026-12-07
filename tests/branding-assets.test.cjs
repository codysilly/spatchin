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
    [master]: 'e1e1d04638680ba4a360f7e724d761c3d2f750c0fd7ccc1fca7b2ca808aa85e1',
    'paperplane-blue-glow-16.png':
      '5264dbfc51e85f9290b2ba9d64791bd3494252599e021e0d1ba57b856cf01751',
    'paperplane-blue-glow-32.png':
      'ffc2469c8efe6cbdabf6e1deb8b94ccc2d3972d705ec6df8af491e64bc85b7d3',
    'paperplane-blue-glow-180.png':
      'bbcd1b2fb5da9e6c27b34c3c895991c080c6c32079235d5fb38eba4830afca66',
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
